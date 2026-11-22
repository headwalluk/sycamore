# Your First Project: Regional News & Weather

This walkthrough teaches you how to build a real project with your agent by working through a concrete example: a news and weather collator that understands your location and fetches relevant regional headlines.

You'll learn:

- How to brief your agent clearly (the most important skill)
- How your agent builds iteratively, asking clarifying questions
- How to test your work
- How to extend it later

**Time:** ~10–20 minutes for the build; testing adds another 10–15 minutes.

---

## Before you start

A little housekeeping first — getting your ducks in a row now saves a stalled build later.

This walkthrough has your agent write and run small Python scripts, so it needs three things in place:

1. **The `shell_exec` and `web_fetch` tools enabled.** They're built in, but opt-in — they're switched on in the `[tools]` section of your `sycamore.toml`. See the [configuration reference](../docs/configuration-reference.md#tools) if you need to enable them.
2. **Python 3 on the host** — the scripts your agent writes run with it.
3. **Internet access**, so your agent can fetch news and weather.

The easiest way to confirm all three is to just ask your agent. Paste this in:

```
Can you check that web_fetch and shell_exec tools are both enabled, and that Python3 is available on the host?
```

If something's missing, your agent will tell you — sort it out before moving on. Starting any project by confirming your tools are ready is a good habit to build.

---

## The Brief

First, switch to the model alias set up for software work. In your chat interface, type:

```
/model code
```

This points the conversation at the `code` alias, which is tuned for writing careful, consistent code.

Now, paste this prompt into the chat:

---

I want to build a project that shows me regional news and weather for any location. We'll need news sources for the UK, France, Germany, Europe, USA, Asia and a catch-all for Worldwide news. We'll want to be able to add/change/remove news sources later. When I ask for news and weather for a location, you need to figure out the most appropriate news source to use. I don't mind what source you use for weather, as long as it's correct. When you display the news and weather, we need to see a citation for the news source used (e.g. BBC UK, Washington Post, or whatever). It would also be neat to see where you sourced the weather data from.

Any questions?

---

**Why this prompt works:**

- **Specific problem statement** — "shows me regional news and weather for any location"
- **Constraints** — Seven named regions, plus extensibility ("add/change/remove later")
- **Decision logic** — "figure out the most appropriate news source" (delegates to your agent's judgment)
- **Output requirements** — Citations for both news and weather
- **Open door** — "Any questions?" invites your agent to clarify before building

This is the opposite of vague. You're not saying "build me a news app" or "I want news stuff". You're describing the _problem_, the _constraints_, and the _output_. Your agent can now make informed decisions about implementation.

---

## Building the Project

Your agent will likely ask clarifying questions:

- Which news sources should it use for each region? (BBC for UK, France24 for France, etc.)
- What weather API? (Open-Meteo is free and doesn't require authentication)
- How should it determine which region a location belongs to? (Use an LLM prompt to map location → region)
- What format for the output? (JSON for machine-readability, or markdown for humans?)

Answer these questions conversationally. You don't need to know the answers in advance — your agent will suggest options, and you pick what feels right.

### Example conversation flow

**You:** [Paste the prompt above]

**Your agent:** "I have a few clarifying questions before I start building..."

**You:** Answer each question. For example:

- "Use BBC News for UK, France24 for France, Deutsche Welle for Germany, Euronews for Europe, NPR for USA, Al Jazeera for Asia, and BBC World Service as the fallback."
- "Open-Meteo is fine for weather."
- "Use an LLM prompt to map location → region. That way I can ask for 'London' and you'll figure out if I mean London UK or London, Ohio."
- "JSON output is good. Include the news headline, 3 runners-up, and weather summary."

**Your agent:** "Got it. I'll build this now..."

Your agent will create something like this:

- A project directory with a clear structure
- Python scripts to fetch and cache data
- An LLM prompt file for region determination
- A README documenting how to use it

> **If a news source won't cooperate:** some sites are awkward to fetch from automatically (paywalls, bot-blocking, or markup that changes). If one doesn't work reliably, just say so — your agent can suggest an alternative (an RSS feed is usually the robust choice). Don't get pulled into perfecting the sources, though: the point of this project is learning to build _with_ your agent, not building the perfect news reader.

---

## Testing Your Work

Once your agent has built the project, test it with a few locations:

```
Show me news and weather for Madrid
```

Your agent will:

1. Read the region-determination prompt
2. Decide Madrid → Europe
3. Fetch European news (Euronews)
4. Fetch weather for Madrid's coordinates
5. Return a summary with citations

Try a few more:

```
Show me news and weather for Tokyo
```

```
Show me news and weather for New York
```

Each should fetch the appropriate regional news and local weather. The citations should tell you _where_ the data came from.

---

## What You've Built

Your project now has:

- **Modular design** — News sources are configured in one place; easy to swap them out
- **LLM-powered disambiguation** — Handles ambiguous location names (London UK vs. London, Ohio)
- **Clear output** — Citations so you know what you're reading and where it came from

This is a real, useful tool which you can extend and refine to suit your needs.

Important: When you start or finish a chunk of work, check which model you're using by typing `/model`. If you've been working on a coding project and you've reached the end, you likely want to enter `/model chat` to go back to general conversation mode.

---

## Next Steps

### Try extending it

Your agent can extend the project for you. For example, ask:

```
Find a good news source for Spain and add it to the project.
```

Once your agent has done that, try asking for the local news in Madrid again to confirm the new source is used instead of the European fallback news source.

This demonstrates how easy it is to modify and extend your projects.

### Automate it

If your agent can send email (an email helper, say), you can automate daily news and weather delivery. Ask your agent:

```
Every morning at 8am run the local news and weather project for London UK, then email me the report
```

Your agent will set up the automation and you'll receive your news and weather each morning.

### Change the output

Want the summary as a newsletter email instead of JSON? Your agent can rewrite the output script to send emails with formatted HTML.

### Integrate with other tools

Want to post the summary to a Slack channel, or save it to a file? Your agent can extend the project to do that.

---

## Advanced: Exploring What Was Built

This section is for power users who want to understand the implementation in detail. Rather than explaining the architecture here, we'll show you how to _discover_ it yourself by asking your agent the right questions.

Your agent has built a real project on disk. It's yours to inspect, modify, and extend. Here are some prompts that will help you understand what's there:

### Discover the project structure

```
Show me where this project is saved, and list the filesystem layout for the project.
```

Your agent will show you the directory structure, file names, and a brief description of what each file does.

### Understand a specific script

Pick any Python script and ask:

```
Explain what fetch_news.py does, line by line.
```

Your agent will walk you through the code, explaining the logic, the libraries it uses, and why each step is necessary.

### Learn about the data format

```
Show me an example of what's in the cache files. What does the JSON structure look like?
```

Your agent will show you sample data and explain what each field means.

### Understand the region-determination logic

```
How does the project figure out which region to use for a given location? Show me the prompt and explain how it works.
```

Your agent will explain the LLM-based disambiguation and show you how to modify it.

### See the full pipeline in action

```
Walk me through the entire process of fetching news and weather for a location, from start to finish. What happens at each step?
```

Your agent will trace through the execution, showing you which scripts run, what data they produce, and how it all fits together.

### Modify the implementation

Once you understand what's there, you can ask your agent to change it:

```
The weather output is in Celsius. Can you add Fahrenheit as well?
```

```
I want to cache the data for 24 hours instead of fetching fresh data every time. How would you do that?
```

```
Show me how to add a new region (e.g., Middle East). What files would I need to change?
```

Your agent can answer these questions, show you the changes, and make them for you.

### Inspect the actual files

You can also read the files directly. Ask your agent:

```
What's the path to the project? I want to look at the code myself.
```

Then use your editor or `cat` to inspect the files. Your agent can explain anything you find confusing.

---

## Key Takeaways

1. **Clear briefs lead to better builds.** The more specific you are about the problem, constraints, and output, the better your agent can help.

2. **Ask clarifying questions.** "Any questions?" gives your agent a chance to refine the request before building.

3. **Test iteratively.** Build → test → refine → extend. Don't try to build the perfect project on the first go.

4. **Your agent is a guide.** You don't need to understand every line of code. Ask your agent to explain things, and they will.

5. **Projects are discoverable.** Everything your agent builds is on disk, readable, and modifiable. You own it.

6. **Extend fearlessly.** Your agent can help you modify, extend, and debug your projects. Ask questions.

---

## What's Next?

- **Building a helper:** The next walkthrough shows how to package reusable code as a helper (e.g., a "news fetcher" helper that other projects can use).
- **Extending your project:** Turn this project into something that runs on a schedule and delivers results automatically.
- **Connecting an MCP server:** Integrate with external APIs and services using your agent's MCP client.
