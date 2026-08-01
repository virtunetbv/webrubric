# The base is pinned by digest, not by tag alone: the browser build, OS, and fonts are part
# of what a WebRubric measurement means (plan §12.1, §20).
FROM mcr.microsoft.com/playwright:v1.62.1-noble@sha256:dcc5531e97840b9b5e794f2814476b21571c5124a3fca2267d73041f56e7580e

WORKDIR /opt/webrubric

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY bin ./bin
RUN npm run build && npm prune --omit=dev

# MIT requires the notice and permission text to accompany copies of WebRubric's own bytes.
# The Apache-2.0 dependencies keep their own LICENSE and NOTICE files under node_modules,
# where `npm ci` installed them and nothing in this build removes them.
COPY LICENSE ./LICENSE

# Build-authored version marker. `doctor` reads this file rather than an environment variable,
# so no variable a caller sets can forge it, and the unprivileged runtime user cannot rewrite it
# in an unmodified container. It is NOT operator-proof: whoever runs the container can bind-mount
# over this path, and a derived image can rewrite it as root. Verifying that the running image is
# the pinned one is the job of whatever orchestrates the run, against the image digest.
# scripts/check-image-pin.mjs binds this literal to the FROM tag, the dependency pin, and the
# lockfile; CI fails if they drift.
RUN install -d -m 0755 /etc/webrubric \
    && printf '1.62.1\n' > /etc/webrubric/image-playwright-version \
    && chmod 0444 /etc/webrubric/image-playwright-version

# `pwuser` is created by the base image. The image otherwise runs as root, which disables the
# Chromium sandbox against an untrusted application under test (§5, §6.2 B2).
USER pwuser

# A seccomp profile CANNOT be applied from a Dockerfile — it is supplied to the container
# runtime at `docker run` time. `doctor` refuses to pass without the required policy; see the
# README for the exact run command and docs/seccomp.md for the profile.
ENTRYPOINT ["node", "/opt/webrubric/bin/webrubric"]
