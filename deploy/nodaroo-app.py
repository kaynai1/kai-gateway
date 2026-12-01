#!/usr/bin/env python3
# kai-gateway 常驻备机 c 启动器（0.7.5）：给只能跑 /home/container/app.py 的翼龙（Pterodactyl）面板用，代替 systemd。
# - 没有 bun 就下载到 ~/.bun/bin（CPU 不支持 AVX2 时用 baseline 版）
# - 没有插件库就 git clone magpie-community/plugins 到 kai-gateway/ref/plugins（之后由 codesync 切到主机同一提交）
# - 没有网关代码就从 Worker 的 KV「code」下载主机发布的代码包
# - 以子进程跑网关（GW_NODE=c，端口 SERVER_PORT，数据 ~/gateway-data），日志转发到控制台；退出后自动重启
#   （主备同步恢复数据、codesync 跟随新版本时，网关会 process.exit，由这里重新拉起）
# - .env 里有 TUNNEL_TOKEN 时同时跑 cloudflared（Cloudflare Tunnel），同样自动重启
# 控制台命令：gw restart / cf restart / status / help
# 配置：~/gateway-data/.env（GW_ADMIN_PASSWORD、GW_CRON_TOKEN、GW_BACKUP_KEY、GW_ACCESS_KEY、GW_BOOT_WORKER、TUNNEL_TOKEN 等）
import io, os, platform, signal, subprocess, sys, threading, time, urllib.request, zipfile, tarfile

HOME = os.environ.get("HOME") or "/home/container"
if not os.path.isdir(HOME):
    HOME = "/home/container"
BUN_VERSION = os.environ.get("BUN_VERSION", "1.4.4")
BUN = os.path.join(HOME, ".bun", "bin", "bun")
ROOT = os.path.join(HOME, "kai-gateway")
GW = os.path.join(ROOT, "gateway")
PLUG = os.path.join(ROOT, "ref", "plugins")
DATA = os.path.join(HOME, "gateway-data")
CF = os.path.join(HOME, ".cloudflared", "cloudflared")
PORT = os.environ.get("SERVER_PORT", "8080")
UA = {"User-Agent": "kai-gateway-launcher"}

stop = False
procs = {}


def log(*a):
    print(time.strftime("%m-%d %H:%M:%S"), "[app]", *a, flush=True)


def load_env():
    env = {}
    try:
        with open(os.path.join(DATA, ".env")) as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    except FileNotFoundError:
        pass
    return env


def download(url, timeout=300):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
        return r.read()


def bun_ok():
    try:
        out = subprocess.run([BUN, "--version"], capture_output=True, text=True, timeout=30)
        return out.returncode == 0 and out.stdout.strip()
    except Exception:
        return False


def ensure_bun():
    if os.path.exists(BUN) and bun_ok():
        return
    try:
        avx2 = "avx2" in open("/proc/cpuinfo").read()
    except Exception:
        avx2 = False
    variants = ["bun-linux-x64", "bun-linux-x64-baseline"] if avx2 else ["bun-linux-x64-baseline"]
    if platform.machine() in ("aarch64", "arm64"):
        variants = ["bun-linux-aarch64"]
    for v in variants:
        url = f"https://github.com/oven-sh/bun/releases/download/bun-v{BUN_VERSION}/{v}.zip"
        log("下载 bun", v, BUN_VERSION)
        try:
            z = zipfile.ZipFile(io.BytesIO(download(url)))
            os.makedirs(os.path.dirname(BUN), exist_ok=True)
            with open(BUN, "wb") as f:
                f.write(z.read(f"{v}/bun"))
            os.chmod(BUN, 0o755)
            ver = bun_ok()
            if ver:
                log("bun 就绪", ver)
                return
            log("bun 不能运行，换下一个版本")
        except Exception as e:
            log("下载 bun 失败", e)
    raise SystemExit("bun 安装失败")


def ensure_plugins():
    if os.path.isdir(os.path.join(PLUG, ".git")):
        return
    os.makedirs(os.path.dirname(PLUG), exist_ok=True)
    log("克隆插件库 magpie-community/plugins")
    subprocess.run(["git", "clone", "-q", "--filter=blob:none", "https://github.com/magpie-community/plugins.git", PLUG], check=False)


def ensure_code(env):
    if os.path.exists(os.path.join(GW, "src", "server.ts")):
        return
    w, t = env.get("GW_BOOT_WORKER"), env.get("GW_CRON_TOKEN")
    if not w or not t:
        raise SystemExit("没有网关代码，且 .env 里没有 GW_BOOT_WORKER / GW_CRON_TOKEN，无法从 Worker 下载")
    log("从 Worker 下载主机发布的代码包")
    req = urllib.request.Request(w.rstrip("/") + "/__gw/code", headers={**UA, "x-cron-token": t})
    with urllib.request.urlopen(req, timeout=120) as r:
        buf = r.read()
    os.makedirs(GW, exist_ok=True)
    tarfile.open(fileobj=io.BytesIO(buf), mode="r:gz").extractall(GW)


def ensure_cloudflared():
    if os.path.exists(CF):
        return True
    try:
        log("下载 cloudflared")
        os.makedirs(os.path.dirname(CF), exist_ok=True)
        with open(CF, "wb") as f:
            f.write(download("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"))
        os.chmod(CF, 0o755)
        return True
    except Exception as e:
        log("下载 cloudflared 失败", e)
        return False


def pump(name, p):
    for line in iter(p.stdout.readline, b""):
        try:
            s = line.decode("utf-8", "replace").rstrip()
        except Exception:
            continue
        if s:
            print(f"[{name}] {s}", flush=True)


def supervise(name, make):
    """跑子进程，退出后重启；连续很快退出时逐步拉长等待（最多 60 秒）"""
    fails = 0
    while not stop:
        cmd, cwd, env = make()
        started = time.time()
        try:
            p = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        except Exception as e:
            log(name, "启动失败", e)
            time.sleep(10)
            continue
        procs[name] = p
        threading.Thread(target=pump, args=(name, p), daemon=True).start()
        code = p.wait()
        procs.pop(name, None)
        if stop:
            break
        ran = time.time() - started
        fails = 0 if ran > 60 else fails + 1
        wait = 1 if fails <= 1 else min(60, 5 * fails)
        log(f"{name} 退出（代码 {code}，运行 {int(ran)} 秒），{wait} 秒后重启")
        time.sleep(wait)


def code_supports_c():
    """旧版网关不认识 GW_NODE=c，会把自己当主机跑（定时签到、推空数据），这种代码一律不启动"""
    try:
        return "isResident" in open(os.path.join(GW, "src", "sync.ts"), encoding="utf-8").read()
    except Exception:
        return False


def gw_cmd():
    while not code_supports_c() and not stop:
        log("网关代码不支持常驻备机 c（需要 0.7.5 以上），暂不启动，每 5 分钟重新检查一次")
        time.sleep(300)
    env = dict(os.environ)
    dot = load_env()
    env.update(dot)
    env.update({
        "GW_NODE": "c",
        "GW_DATA": DATA,
        "PORT": PORT,
        "GW_HOST": dot.get("GW_HOST") or ("127.0.0.1" if dot.get("TUNNEL_TOKEN") and dot.get("TUNNEL_ONLY") == "1" else "0.0.0.0"),
        "PATH": os.path.dirname(BUN) + ":" + env.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": HOME,
    })
    env.pop("TUNNEL_TOKEN", None)
    return [BUN, "run", "src/server.ts"], GW, env


def cf_cmd():
    dot = load_env()
    env = dict(os.environ)
    env["TUNNEL_TOKEN"] = dot.get("TUNNEL_TOKEN", "")
    return [CF, "tunnel", "--no-autoupdate", "--loglevel", "warn", "run"], HOME, env


def console():
    for line in sys.stdin:
        c = line.strip().lower()
        if c in ("gw restart", "restart gw", "restart"):
            p = procs.get("gw")
            log("重启网关") if p else log("网关没在运行")
            p and p.terminate()
        elif c in ("cf restart",):
            p = procs.get("cf")
            p and p.terminate()
        elif c == "status":
            log("运行中：", {k: v.pid for k, v in procs.items()})
        elif c:
            log("可用命令：gw restart / cf restart / status")


def shutdown(*_):
    global stop
    stop = True
    log("收到停止信号，结束子进程")
    for p in list(procs.values()):
        try:
            p.terminate()
        except Exception:
            pass
    deadline = time.time() + 10
    for p in list(procs.values()):
        try:
            p.wait(max(0.1, deadline - time.time()))
        except Exception:
            p.kill()
    os._exit(0)


def main():
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    os.makedirs(DATA, exist_ok=True)
    log(f"kai-gateway 常驻备机 c 启动器，端口 {PORT}")
    ensure_bun()
    ensure_plugins()
    ensure_code(load_env())
    threading.Thread(target=console, daemon=True).start()
    if load_env().get("TUNNEL_TOKEN") and ensure_cloudflared():
        threading.Thread(target=supervise, args=("cf", cf_cmd), daemon=True).start()
    supervise("gw", gw_cmd)


if __name__ == "__main__":
    main()
