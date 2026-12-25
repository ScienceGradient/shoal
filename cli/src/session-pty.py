import base64
import fcntl
import json
import os
import select
import signal
import struct
import sys
import termios
import time


def resize(fd, rows, cols):
    rows = max(4, min(500, int(rows)))
    cols = max(10, min(1000, int(cols)))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def send(fd, data):
    while data:
        data = data[os.write(fd, data):]


def relay(master):
    buf = b""
    while True:
        ready, _, _ = select.select([master, 0], [], [])
        if master in ready:
            try:
                out = os.read(master, 16384)
            except OSError:
                break
            if not out:
                break
            send(1, out)
        if 0 in ready:
            data = os.read(0, 32768)
            if not data:
                break
            buf += data
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                msg = json.loads(line)
                if msg["type"] == "resize":
                    resize(master, msg["rows"], msg["cols"])
                if msg["type"] == "in":
                    send(master, base64.b64decode(msg["data"], validate=True))
            if len(buf) > 65536:
                break


master, slave = os.openpty()
resize(slave, sys.argv[1], sys.argv[2])
pid = os.fork()
if pid == 0:
    os.close(master)
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for fd in range(3):
        os.dup2(slave, fd)
    os.close(slave)
    os.execv(sys.argv[3], sys.argv[3:])
os.close(slave)
try:
    relay(master)
finally:
    os.close(master)
    for i in range(40):
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            break
        if i in (2, 20):
            try:
                os.killpg(pid, signal.SIGHUP if i == 2 else signal.SIGTERM)
            except ProcessLookupError:
                pass
        time.sleep(0.05)
    else:
        os.kill(pid, signal.SIGKILL)
        _, status = os.waitpid(pid, 0)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1)
