"""Exercise installed-command boundaries without invoking external services."""
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

from release_tools import cli


class CLITests(unittest.TestCase):
    def test_all_commands_dispatch_bundled_runtime(self):
        cases = [(['deploy', 'alpha'], 'deployment.py'),
                 (['deploy', 'beta'], 'deployment.py'),
                 (['apple', 'upload'], 'crow.sh'),
                 (['apple', 'recover'], 'crow.sh'),
                 (['apple', 'inspect'], 'crow.sh'),
                 (['apple', 'native-validate'], 'native-validate.sh'),
                 (['apple', 'simulator-smoke'], 'simulator-smoke.sh'),
                 (['play', 'upload'], 'play-crow.sh'),
                 (['firebase', 'upload'], 'firebase.sh'),
                 (['android', 'setup'], 'android-setup.sh'),
                 (['android', 'check'], 'android-check.sh')]
        for argv, script in cases:
            with self.subTest(argv=argv), patch.object(cli.subprocess, 'call', return_value=0) as call:
                with self.assertRaises(SystemExit) as exit:
                    cli.main(argv)
                self.assertEqual(exit.exception.code, 0)
                command = call.call_args.args[0]
                self.assertIn(str(cli.RUNTIME/script), command)
                self.assertTrue((cli.RUNTIME/script).is_file())
                path = call.call_args.kwargs['env']['PATH']
                self.assertEqual(path.split(os.pathsep)[0], str(Path(sys.executable).parent))

    def test_custom_apple_configuration_and_nonzero_exit_propagate(self):
        with patch.object(cli.subprocess, 'call', return_value=7) as call:
            with self.assertRaises(SystemExit) as exit:
                cli.main(['apple', 'upload', '--config', 'custom/app.json'])
        self.assertEqual(exit.exception.code, 7)
        self.assertEqual(call.call_args.kwargs['env']['APPLE_CONFIG'], 'custom/app.json')

    def test_direct_native_verification_does_not_load_secrets(self):
        with patch.object(cli.subprocess, 'call', return_value=0) as call:
            with self.assertRaises(SystemExit): cli.main(['apple', 'native-validate'])
        self.assertEqual(call.call_args.args[0], ['bash', str(cli.RUNTIME/'native-validate.sh')])

    def test_deployment_authentication_failure_stops_dispatch(self):
        # Using a missing secret script makes the shell fail before the Python
        # action can run; this checks the real command, not a mocked exit code.
        import tempfile
        import subprocess
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(cli, 'RUNTIME', Path(directory)):
                # A fake deployment script would leave a marker if it ran.
                marker=Path(directory)/'ran'
                (Path(directory)/'deployment.py').write_text(f'from pathlib import Path\nPath({str(marker)!r}).touch()\n')
                with self.assertRaises(SystemExit) as exit:
                    cli.main(['deploy', 'alpha'])
                self.assertNotEqual(exit.exception.code,0)
                self.assertFalse(marker.exists())
