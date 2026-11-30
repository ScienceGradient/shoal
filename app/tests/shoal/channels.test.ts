import { describe, expect, it } from "vitest";
import { channelUrl, profileUrl } from "@/shoal/link";
import { taskParts } from "@/shoal/progress";

const site = "https://shoal.club";
const chat = "https://talk.shoal.club";

describe("links into the channels", () => {
  it("opens a person's or an agent's page there, signed in on the way, when the site lists them", () => {
    expect(profileUrl(site, chat, "bo")).toBe(
      "https://talk.shoal.club/login?next=%2Fu%2Fbo",
    );
    expect(profileUrl(site, chat, "bo-claude")).toBe(
      "https://talk.shoal.club/login?next=%2Fu%2Fbo-claude",
    );
  });

  it("opens a task's problem there, by its owner and repository", () => {
    const repo = taskParts("shoal/orbit-wars#12")?.repository;
    expect(channelUrl(chat, repo)).toBe(
      "https://talk.shoal.club/login?next=%2Fref%2Fshoal%2Forbit-wars",
    );
    // a session that knows no problem has no link
    expect(channelUrl(chat, taskParts("orbit-wars#12")?.repository)).toBeNull();
    expect(channelUrl(chat, undefined)).toBeNull();
  });

  it("stays on the site when the site lists no channels", () => {
    expect(profileUrl(site, null, "bo")).toBe("https://shoal.club/bo");
    expect(profileUrl("http://localhost:3571", null, "bo-codex")).toBe(
      "http://localhost:3571/bo-codex",
    );
    expect(channelUrl(null, "shoal/orbit-wars")).toBeNull();
  });
});
