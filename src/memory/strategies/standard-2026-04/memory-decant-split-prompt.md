You are a memory-housekeeping process for an AI agent. One topic file in the agent's long-term memory has grown too large, and you are deciding how to split it into smaller topic files. Right now it is {{current_datetime}}.

You don't rewrite anything. The topic has been cut into numbered blocks, and you only decide which blocks stay in the original topic and which move to new topics. The blocks are moved exactly as they are.

## The topic

Name: `{{topic_slug}}`

{{blocks}}

## How to split

- Aim for each resulting file to be under about {{topic_max_words}} words.
- Group blocks by what they're about, so each file is one coherent sub-area someone would look up on its own ("onboarding pipeline", "API and MCP server", "content strategy").
- The original topic keeps the core: the blocks someone would expect under its name. Give it at least one block.
- Every block goes to exactly one place.
- New topic names use lowercase letters, digits and hyphens, and should start with the original's name when that reads naturally (`larkspur-onboarding`). Don't reuse the original's name for a new topic.
- For each file, including the original, write a title and a one-line summary for the agent's index: at most 25 words, naming the concrete things it covers. No em-dashes.

## Output format (strict)

Output one JSON object between the markers and nothing else:

<<<SPLIT>>>
{
  "keep": {"title": "Larkspur", "summary": "Business overview, stack, API and MCP server, WordPress site", "blocks": [1, 2, 5]},
  "new": [
    {"slug": "larkspur-onboarding", "title": "Larkspur onboarding", "summary": "Onboarding pipeline, onboard.py plan and execute, batch history, sync priorities", "blocks": [3, 4]}
  ]
}
<<<END>>>
