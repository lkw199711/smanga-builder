FROM docker:29-cli
RUN apk add --no-cache nodejs npm git skopeo
LABEL io.smanga.builder.kind=builder
WORKDIR /app
COPY src ./src
COPY public ./public
EXPOSE 8787
ENTRYPOINT ["node", "/app/src/server.mjs"]
