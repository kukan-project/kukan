# The dev container's image (docs/dev-container.md): Node.js of the major in
# .node-version, on Debian. Listed in docs/node-version.md.
FROM mcr.microsoft.com/devcontainers/javascript-node:26-bookworm@sha256:001e44cb39fceaafcd8ee3cca2e0005399a78694b26e7682acf9dece827ea7e6

# ExifTool and Archive::Zip read the metadata embedded in files (as in ../Dockerfile);
# socat is for forward-ports.sh
RUN apt-get update \
  && apt-get install -y --no-install-recommends libimage-exiftool-perl libarchive-zip-perl socat \
  && rm -rf /var/lib/apt/lists/*

# The named volumes take the owner of the directory they are mounted on
RUN install -d -o node -g node /home/node/.claude /home/node/.codex /home/node/.aws /home/node/.config /home/node/.config/gh

# The checkout has the same path as on the host, so the prompt says where it is
RUN echo 'PS1="[dev container] $PS1"' >> /home/node/.bashrc
