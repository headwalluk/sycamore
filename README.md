# Sycamore

![Version](https://img.shields.io/badge/version-1.0.1-2e7d32)
![License](https://img.shields.io/badge/license-AGPL--3.0-blue)
![Node](https://img.shields.io/badge/Node-%E2%89%A524.21-5fa04e?logo=node.js&logoColor=white)
![Self-hosted](https://img.shields.io/badge/self--hosted-yes-blueviolet)

**Self-hosted, always-on AI agent.**

Sycamore is an AI agent you run on your own hardware: a Raspberry Pi, a home server, a cloud VM. It's on all the time, not just when you're talking to it. It runs scheduled programs, reacts to events such as incoming email, and carries context across days and weeks through a layered memory that it tidies itself overnight. One node runs one agent, under its own system user account. The operating system is the security boundary, so Sycamore doesn't reinvent sandboxing: the agent can do whatever its user account can do, and no more.

It's for people who are comfortable with Linux and want an agent they own outright. Your data stays on your machine, and you choose the model provider. New capabilities are plain scripts on disk that you can read and test, not a plugin framework. If you want a chatbot in a browser tab, this isn't it. If you want a colleague with its own email address, its own files and a memory of last week, it might be.

## Documentation

- **[Why Sycamore exists](./docs/why-sycamore-exists.md):** the thinking behind it, and the trade-offs.
- **[Installation](./docs/installation.md):** from a fresh Linux box to a running agent.
- **[Podman](./docs/podman.md):** agents in rootless Podman containers, one per container.
- **[Configuration reference](./docs/configuration-reference.md):** every setting in "sycamore.toml".
- **[CLI reference](./docs/cli.md):** the admin CLI.
- **[Doctor](./docs/doctor.md):** the health check to run after every upgrade.
- **[Memory](./docs/memory.md):** the memory tiers, the dream and consolidation.
- **[Programs](./docs/programs/overview.md):** scheduled and long-running work.
- **[Backup](./docs/backup.md):** mirrors, snapshots and restores.
- **[Training manuals](./docs/training/TOC.md):** onboarding an agent for a kind of work.
- **[Full index](./docs/TOC.md):** everything else, including the chat-socket protocol for client authors.

## License

Sycamore is licensed under the [GNU Affero General Public License v3.0](./LICENSE). Copyright (C) 2026 Headwall Networks Ltd, trading as Headwall Hosting.

If you run a modified version of Sycamore as a service for other people, the AGPL requires you to share your changes with them under the same licence.

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).
