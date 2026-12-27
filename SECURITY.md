# Security

Please report a vulnerability privately through **Security > Report a vulnerability** on GitHub, not in a public issue.

Before real use:

- Change every password in `docker-compose.yml`. They are for local development.
- Set `GATEWAY_SECRET` to a random string of at least 32 characters and keep it out of the repository. Anyone who has it can sign a token for any person.
- Give the gateway a read-only login to each source.
- Put TLS in front of the MCP server.
- Do not use `--dev-as` outside your own machine. It listens on localhost only.
- Review changes to `pack.yaml` like code: access rules are SQL.
