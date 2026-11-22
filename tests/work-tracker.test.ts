import { describe, it, expect } from "vitest";
import { WorkTracker } from "../src/lib/work-tracker.js";

describe("WorkTracker", () => {
  it("forgets work once it settles, whether it resolves or rejects", async () => {
    const tracker = new WorkTracker("test");
    const resolved = tracker.track(Promise.resolve("ok"));
    const rejected = tracker.track(Promise.reject(new Error("no")));
    expect(tracker.size).toBe(2);

    await resolved;
    await expect(rejected).rejects.toThrow("no");
    await new Promise((r) => setTimeout(r, 0));
    expect(tracker.size).toBe(0);
  });

  it("drain waits for running work to finish", async () => {
    const tracker = new WorkTracker("test");
    let isDone = false;
    void tracker.track(
      new Promise<void>((resolve) =>
        setTimeout(() => {
          isDone = true;
          resolve();
        }, 50),
      ),
    );

    expect(await tracker.drain(1000)).toBe(0);
    expect(isDone).toBe(true);
  });

  it("drain gives up after the timeout and reports what is still running", async () => {
    const tracker = new WorkTracker("test");
    void tracker.track(new Promise<void>(() => {}));

    const started = Date.now();
    expect(await tracker.drain(50)).toBe(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
