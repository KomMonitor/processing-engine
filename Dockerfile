FROM node:26.13.0-alpine3.24@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS build
WORKDIR /code
# Git is a build-only tool for the exact helper commit recorded by package-lock.json.
RUN apk add --no-cache git
COPY package.json package-lock.json jsdoc.json ./
COPY resources ./resources
RUN git config --global url.https://github.com/.insteadOf ssh://git@github.com/ \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm -f /root/.gitconfig
COPY index.js ./
COPY api ./api
COPY controllers ./controllers
COPY service ./service
COPY utils ./utils
COPY docs ./docs
COPY test ./test
RUN npm test && npx --no-install jsdoc -c jsdoc.json \
    && rm -rf /code/test /code/tmp \
    && mkdir -p /code/tmp

FROM node:26.13.0-alpine3.24@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216
WORKDIR /code
COPY --from=build /code /code
ENV NODE_OPTIONS=--max_old_space_size=4096
EXPOSE 8086
CMD ["npm", "start"]
