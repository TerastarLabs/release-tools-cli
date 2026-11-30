"""Installed entry point; runtime files are bundled with this version."""
import argparse
import os
from pathlib import Path
import subprocess
import sys

from . import __version__

RUNTIME = Path(__file__).with_name('_runtime')


def main(argv=None):
    parser = argparse.ArgumentParser(prog='release-tools', description=__doc__)
    parser.add_argument('--version', action='version', version='%(prog)s ' + __version__)
    commands = parser.add_subparsers(dest='command', required=True)
    deploy = commands.add_parser('deploy', help='create an Alpha or Beta GitHub deployment')
    deploy.add_argument('action', choices=['alpha', 'beta'])
    apple = commands.add_parser('apple', help='build, upload, recover, inspect, or validate an Apple app')
    apple.add_argument('action', choices=['upload', 'recover', 'inspect', 'native-validate', 'simulator-smoke'])
    apple.add_argument('--config', default='apple/app.json')
    play = commands.add_parser('play', help='build and upload to a closed Google Play track')
    play.add_argument('action', choices=['upload'])
    firebase = commands.add_parser('firebase', help='build and distribute an Android tester APK')
    firebase.add_argument('action', choices=['upload'])
    android = commands.add_parser('android', help='prepare a Linux SDK runner or check Android builds')
    android.add_argument('action', choices=['setup', 'check'])
    args = parser.parse_args(argv)
    env = dict(os.environ)
    # Shell children must use this installation's Python and dependencies.
    env['PATH'] = str(Path(sys.executable).parent) + os.pathsep + env.get('PATH', '')
    if args.command == 'apple':
        env['APPLE_CONFIG'] = args.config
        script = args.action + '.sh' if args.action in ('native-validate', 'simulator-smoke') else 'crow.sh'
        command = ['bash', str(RUNTIME/script)]
        if script == 'crow.sh': command.append(args.action)
    elif args.command == 'android':
        command = ['bash', str(RUNTIME/('android-' + args.action + '.sh'))]
    elif args.command == 'firebase':
        command = ['bash', str(RUNTIME/'firebase.sh')]
    else:
        # These commands need a forge token for live source selection. Reading
        # the installed package never needs credentials.
        action = ([sys.executable, str(RUNTIME/'deployment.py'), args.action]
                  if args.command == 'deploy' else ['bash', str(RUNTIME/'play-crow.sh')])
        command = ['bash', '-c', 'set -euo pipefail; . "$1"; shift; exec "$@"', 'release-tools',
                   str(RUNTIME/'github-token.sh'), *action]
    raise SystemExit(subprocess.call(command, env=env))


if __name__ == '__main__':
    raise SystemExit(main())
