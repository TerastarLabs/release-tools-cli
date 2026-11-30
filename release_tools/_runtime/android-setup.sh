#!/usr/bin/env bash
set -euo pipefail
# SDK image provides Java 21 and Android 36; install the small CLI dependencies.
apt-get update -qq
apt-get install -y -qq python3 python3-venv unzip xz-utils ca-certificates
curl --fail --silent --show-error https://nodejs.org/dist/v22.16.0/node-v22.16.0-linux-x64.tar.xz -o /opt/node.tar.xz
curl --fail --silent --show-error https://nodejs.org/dist/v22.16.0/SHASUMS256.txt -o /opt/node-shasums
(cd /opt && sed -n '/ node-v22.16.0-linux-x64.tar.xz$/p' node-shasums | sed 's/node-v22.16.0-linux-x64.tar.xz/node.tar.xz/' | sha256sum -c -)
tar -xJf /opt/node.tar.xz -C /usr/local --strip-components=1
rm /opt/node.tar.xz /opt/node-shasums
curl --fail --silent --show-error --location https://github.com/bitwarden/sdk-sm/releases/download/bws-v1.0.0/bws-x86_64-unknown-linux-gnu-1.0.0.zip -o /opt/bws.zip
unzip -q /opt/bws.zip -d /usr/local/bin
rm /opt/bws.zip
node --version
java -version
