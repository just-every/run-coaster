"""Run a foreground command with a Linux child reaper for containers without init."""

import ctypes
import os
import signal
import subprocess
import sys

PR_SET_CHILD_SUBREAPER = 36


def main():
    if sys.platform != 'linux' or len(sys.argv) < 2:
        sys.exit('Usage on Linux: python3 scripts/run-with-init.py COMMAND [ARGUMENTS]')
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0):
        error = ctypes.get_errno()
        sys.exit(f'Could not start the Linux child reaper: {os.strerror(error)}')

    child = subprocess.Popen(sys.argv[1:], start_new_session=True)

    def forward(signum, _frame):
        try:
            os.kill(child.pid, signum)
        except ProcessLookupError:
            pass

    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, forward)

    # Reap the command and any orphaned descendants as they exit.
    while True:
        pid, status = os.wait()
        if pid == child.pid:
            child.returncode = os.waitstatus_to_exitcode(status)
            return child.returncode if child.returncode >= 0 else 128 - child.returncode


if __name__ == '__main__':
    sys.exit(main())
