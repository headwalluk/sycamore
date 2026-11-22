import { describe, expect, it } from "vitest";
import { parseTomlConfig } from "../src/config/toml.js";
import {
  newConversationStartedMessage,
  placeholderConversationTitle,
} from "../src/locale/placeholders.js";
import { buildLocaleHintText } from "../src/locale/index.js";

describe("parseTomlConfig [agent].locale", () => {
  it("accepts a valid BCP-47 tag and canonicalises it", () => {
    const cfg = parseTomlConfig('[agent]\nlocale = "en-gb"\n');
    expect(cfg.agent.locale).toBe("en-GB");
  });

  it("omits the field when the [agent] section is absent", () => {
    const cfg = parseTomlConfig("[chat]\nauto_title_after_turns = 6\n");
    expect(cfg.agent.locale).toBeUndefined();
  });

  it("throws loudly when locale is not a string", () => {
    expect(() => parseTomlConfig("[agent]\nlocale = 42\n")).toThrow(/\[agent\]\.locale/);
  });

  it("throws loudly when locale is not a valid BCP-47 tag", () => {
    expect(() => parseTomlConfig('[agent]\nlocale = "not a tag"\n')).toThrow(/\[agent\]\.locale/);
  });
});

describe("buildLocaleHintText", () => {
  it("produces a hint naming the locale", () => {
    const hint = buildLocaleHintText("fr-FR");
    expect(hint).toContain("fr-FR");
    expect(hint.toLowerCase()).toContain("locale");
  });

  it("is stable: same input → same output (prompt-cache friendly)", () => {
    expect(buildLocaleHintText("en-GB")).toBe(buildLocaleHintText("en-GB"));
  });
});

describe("placeholderConversationTitle", () => {
  it("returns English by default", () => {
    expect(placeholderConversationTitle("en-GB")).toBe("New conversation");
    expect(placeholderConversationTitle("en-US")).toBe("New conversation");
    expect(placeholderConversationTitle("en")).toBe("New conversation");
  });

  it("returns the operator's language for covered locales", () => {
    expect(placeholderConversationTitle("fr-FR")).toBe("Nouvelle conversation");
    expect(placeholderConversationTitle("de-DE")).toBe("Neue Unterhaltung");
    expect(placeholderConversationTitle("ar-EG")).toBe("محادثة جديدة");
  });

  it("matches on language subtag regardless of region", () => {
    expect(placeholderConversationTitle("fr-CA")).toBe("Nouvelle conversation");
    expect(placeholderConversationTitle("es-MX")).toBe("Conversación nueva");
  });

  it("falls back to English for unknown language subtags", () => {
    expect(placeholderConversationTitle("xx-YY")).toBe("New conversation");
  });
});

describe("newConversationStartedMessage", () => {
  it("localises the CLI banner", () => {
    expect(newConversationStartedMessage("en-GB")).toBe("New conversation started.");
    expect(newConversationStartedMessage("fr-FR")).toBe("Nouvelle conversation démarrée.");
  });

  it("falls back to English for unknown languages", () => {
    expect(newConversationStartedMessage("xx")).toBe("New conversation started.");
  });
});
