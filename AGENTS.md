# Repository guidance

Package code lives in `release_tools/`; `_runtime` contains the scripts shipped
inside each wheel. App repositories invoke the installed CLI and must not fetch
or patch individual runtime files. Keep credentials and organization-specific
account records out of this public repository.

Run `python3 -m unittest discover -s tests -t . -v`, check every runtime shell
script with `bash -n`, build a wheel, and verify its installed console entry point.
New CI pipelines use Crow.
