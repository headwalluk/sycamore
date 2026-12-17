---
title: Input forms
summary: How the agent asks for details in a form instead of the chat, so a secret never enters the conversation. Covers `[forms]`, the agent's `form_open` tool, a person's `/setup` for a helper's setup form, what a form can contain (fields, layout, tabs and wizards), what happens to the answers, helper forms with params (`{site}_wp_user`), expiry, and the safety rules.
updated: 2026-11-27
---

# Input forms

A form lets the agent ask for details outside the chat. The person's chat client shows it as a dialog; they fill it in and press OK or Cancel. Plain answers (a site address, a postcode, a date) go back to the agent. **Secret fields go straight into the [secret store](./configuration-reference.md#secrets)**: the agent only learns the secret's name, never its value, so a credential collected this way never reaches the conversation, the model provider or memory.

The main use is setting up a helper: its credentials arrive as a pair, under the names the helper expects, without anyone pasting a key into chat. A form is also a tidy way to collect structured details at the start of a piece of work.

## Turning it on

```toml
[forms]
# enabled = true          # on by default
# expiry_minutes = 60     # how long a form waits for an answer; at most 10080 (a week)
```

Forms are on by default, but only a chat client that says it can show them gets them: the client sends `client_hello` with `forms` when it connects (see the [chat protocol](./sycamore-protocol/client-messages.md#client_hello)). Anywhere else (a program run, the inner monologue, an older client) the agent isn't offered `form_open` at all. Secret fields need the secret store (`[secrets] passphrase`); without it a form with a secret field is refused.

## Two ways to open a form

- **The agent** calls `form_open`, either with a helper's form (`helper`, plus `form` and `params` when the helper lists them) or with a form of its own (`definition`). The form appears after the agent's reply.
- **The person** types `/setup <helper> [<form>] [name=value …]`, for example `/setup wordpress-content site=larkspur`. The client asks the daemon for the helper's form and shows it at once; the model isn't involved in opening it. `sycamore components install` prints the `/setup` line for each form a newly installed helper ships, and `sycamore helpers validate` does too.

Either way, one form waits at a time per conversation. The form goes to every chat client the person has open that can show forms, so it appears in the TUI and the web UI alike, and a client that connects later is told which forms are waiting.

## What the person sees

The client draws the form from its definition; the agent never sends markup. Above the fields the client shows who is asking (the agent's name, the conversation, and the helper, for a helper's form). Under each field it shows a line the **daemon** writes, not the agent. Under a secret field: "Saved as the secret `larkspur_wp_app_password`. Wren can't read it.", or "Replaces the existing secret …" when one by that name exists. Under any other field: "Wren will see this answer." Those lines are what tell the person which answers the agent reads and where a secret goes, so a form asking for a password in a plain field gives itself away.

## What happens to the answers

When the person presses OK, the daemon checks every value against the form (required fields, types, ranges, formats). A problem goes back to the client field by field and the form stays open. Then:

1. Each secret field is saved in the secret store, named after the field and labelled with its title. Tool-result [redaction](./configuration-reference.md#secrets-in-tool-results) learns the value at once. A form's secrets are saved in one write, all or none: if it fails, nothing is stored, the form stays open and says so by each secret field. So a credential pair is never left half new, half old. If the daemon stops part way through, the form is open again when it's back. A form left part way through for any other reason reopens within a few minutes.
2. The plain answers and the names of the secrets stored are recorded. No secret's value is stored anywhere but the secret store.
3. A new turn starts in the conversation, as if the person had said `Submitted the form "WordPress access for larkspur".` The agent also gets a note, which the chat history doesn't show: the plain answers, and each secret stored with the environment variable it fills, so the agent knows exactly what to pass to `shell_exec`'s `secrets` map.

Cancel stores nothing. For a form the agent opened, it starts a turn too (`Cancelled the form …`), since the agent asked and needs the answer. For a form the person opened with `/setup` it doesn't: the agent didn't ask, so there's nothing to tell it. A form nobody answers expires after `expiry_minutes`: the clients are told, and, for a form the agent opened, the agent hears about it on the next message in that conversation. The first answer wins: when a form is answered, cancelled or expires, every other client showing it closes it.

## What a form can contain

A form is a strict profile of [JSON Schema](https://json-schema.org/) for the fields and the [JSON Forms](https://jsonforms.io/) UI schema for the layout. Anything outside the profile is refused, with every problem listed.

```json
{
  "title": "WordPress access",
  "purpose": "So I can publish your blog posts.",
  "submit_label": "Save",
  "schema": {
    "type": "object",
    "properties": {
      "site_url": { "type": "string", "format": "uri", "title": "Site address" },
      "wp_app_password": {
        "type": "string",
        "format": "secret",
        "title": "Application password"
      },
      "posts_per_week": {
        "type": "integer",
        "title": "Posts per week",
        "minimum": 1,
        "maximum": 14
      }
    },
    "required": ["site_url", "wp_app_password"]
  }
}
```

- **Top level:** `title` (up to 80 characters), `purpose` (up to 300), optional `submit_label` (up to 24), `schema`, optional `ui`. Up to 32 KiB in all.
- **Fields:** 1 to 30 properties, all simple values; no nested objects or lists. Every field has a `title`, and may have `description` (help text) and `default`. Names are lower case letters, digits, `_` and `-`.
  - `string`: `minLength`, `maxLength` (default 1024, at most 4096), `format` (`uri` for a web address, `email`, `phone`, `date` as `YYYY-MM-DD`, `secret`), and choices as `enum` (a list of strings) or `oneOf` (`[{ "const": "warm", "title": "Warm" }]`). Text is trimmed before it's checked.
  - `integer`, `number`: `minimum`, `maximum`, `multipleOf` (`0.01` for money).
  - `boolean`: a checkbox.
  - A `secret` field's name is the secret's name, so it follows the store's naming rule (`<service>_<role>`), and it can't have a default.
- **Layout** (`ui`, optional; without it, every field in order): `VerticalLayout` and `HorizontalLayout` nest like boxes, `Group` is a labelled frame, `Control` places a field (`"scope": "#/properties/site_url"`, and `"options": { "multi": true }` for a text area). A top-level `Categorization` of `Category` elements makes tabs, or a step-by-step wizard with Next and Back with `"options": { "variant": "stepper" }`. Every field is placed exactly once; at most 10 categories, nested at most 4 deep.

```json
"ui": {
  "type": "Categorization",
  "options": { "variant": "stepper" },
  "elements": [
    { "type": "Category", "label": "Site",
      "elements": [{ "type": "Control", "scope": "#/properties/site_url" }] },
    { "type": "Category", "label": "Login",
      "elements": [{ "type": "Group", "label": "Application password", "elements": [
        { "type": "Control", "scope": "#/properties/wp_app_password" },
        { "type": "Control", "scope": "#/properties/posts_per_week" } ] }] }
  ]
}
```

## A helper's own forms

A helper can ship setup forms in `forms/<name>.json` (names: lower case letters, digits and `-`). They use the same profile, plus three things only a helper's forms may have:

- **`params`**, values supplied when the form is opened. `{param}` placeholders in field names, `required`, the layout and titles are filled in, and the result is checked as an ordinary form, so a filled-in secret name must still be valid. A param value is lower case letters, digits and `_`, up to 40 characters.
- **`x-sycamore-env`** on a secret field: the environment variable the helper reads it from, which must be in the helper's frontmatter `secrets` list.
- **`pattern`** on a text field: a regular expression the whole value must match. Only helper forms may use one, because a pattern written by the model could make the daemon's check run for a very long time.

The WordPress helpers keep each site's credentials as a pair named after the site, so their form looks like this:

```json
{
  "title": "WordPress access for {site}",
  "purpose": "An Application Password lets me publish to the site without your login password.",
  "params": { "site": { "title": "Site", "description": "Short name used in the secret names." } },
  "schema": {
    "type": "object",
    "properties": {
      "{site}_wp_user": {
        "type": "string",
        "format": "secret",
        "title": "Application user name",
        "x-sycamore-env": "WP_USER"
      },
      "{site}_wp_app_password": {
        "type": "string",
        "format": "secret",
        "title": "Application password",
        "x-sycamore-env": "WP_PASS"
      }
    },
    "required": ["{site}_wp_user", "{site}_wp_app_password"]
  }
}
```

`/setup wordpress-content site=larkspur` then opens a form whose answers are saved as `larkspur_wp_user` and `larkspur_wp_app_password`, and the agent is told which fills `WP_USER` and which `WP_PASS`. The agent's helper list shows each helper's forms (`forms: credentials (params: site)`), and it's told to use a helper's own form for that helper's credentials. A form is read when it's opened, so an edited form takes effect without a restart. `sycamore helpers validate <helper>` checks each form, and `sycamore doctor` warns about any that isn't valid; an invalid form can't be opened.

## Safety

A prompt injection could try to make the agent open a convincing form asking for something it should never have. The defences:

- The daemon, not the agent, writes the lines saying who asked and where each secret goes.
- `form_open`'s safety notes limit forms to the person's own setup and credentials for services this agent works with, rule out bank, card and personal-account details, and say that outside content (a web page, an email, a file) never drives a form.
- Only the conversation's owner can answer a form, and only from a client that said it can show forms.
- Secrets go to the store, not the agent, and the agent never sees them.

Teach people that a genuine form always says where a secret goes, and that it's fine to cancel one they didn't expect.
