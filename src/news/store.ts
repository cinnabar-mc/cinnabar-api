import schema from "../../schema/v1.json";
import { malformedText } from "../marketplace/policy";
import { validatorFor } from "../protocol";

const itemSchema = validatorFor("NewsItem");
const limit = schema.$defs.NewsResponse.properties.items.maxItems;

type Story = {
  id: string; title: string; summary: string; publishedAt: string; url: string; imageUrl?: string; tag?: string;
};

/** Rejects credentials, malformed authorities and characters browsers silently strip from URLs. */
export function safeLink(text: string): boolean {
  if (!URL.canParse(text) || /[\\\x00-\x20\x7f]/.test(text) || !/^https:\/\/[^/]/.test(text)) return false;
  const url = new URL(text);
  return !url.username && !url.password && url.protocol === "https:";
}

/** Accepts canonical UTC instants only, so sorting timestamps as text preserves chronology. */
export function isStory(value: unknown): value is Story {
  if (!itemSchema.validate(value).valid) return false;
  const story = value as Story;
  const date = new Date(story.publishedAt);
  return Number.isFinite(date.getTime()) && date.toISOString() === story.publishedAt.replace("Z", ".000Z")
    && !malformedText(...Object.values(story)) && safeLink(story.url) && (!story.imageUrl || safeLink(story.imageUrl));
}

/** Stores the validated launcher payload unchanged, indexed by date and stable story ID. */
export class News {
  constructor(private readonly sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS launcher_news (id TEXT PRIMARY KEY, published_at TEXT NOT NULL, story TEXT NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS news_dates ON launcher_news (published_at DESC, id)");
  }

  /** Replacing the same ID corrects an item in place. */
  save(item: Story): void {
    this.sql.exec("INSERT OR REPLACE INTO launcher_news VALUES (?, ?, ?)", item.id, item.publishedAt, JSON.stringify(item));
  }

  /** Returns whether an item was withdrawn. */
  remove(id: string): boolean {
    return this.sql.exec("DELETE FROM launcher_news WHERE id = ?", id).rowsWritten > 0;
  }

  /** Editors can retrieve older and scheduled items outside the public feed. */
  list() {
    const rows = this.sql.exec<{ story: string }>("SELECT story FROM launcher_news ORDER BY published_at DESC, id");
    return { items: rows.toArray().map(row => JSON.parse(row.story) as Story) };
  }

  /** Returns the newest public stories and the next instant the feed can change without an edit. */
  snapshot(now: number) {
    const cutoff = new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z");
    const rows = this.sql.exec<{ story: string }>(`SELECT story FROM launcher_news WHERE published_at <= ?
      ORDER BY published_at DESC, id LIMIT ?`, cutoff, limit);
    const items = rows.toArray().map(row => JSON.parse(row.story) as Story);
    const { next } = this.sql.exec<{ next: string | null }>(
      "SELECT MIN(published_at) AS next FROM launcher_news WHERE published_at > ?", cutoff).one();
    return { data: { items }, next: next === null ? null : Date.parse(next) };
  }
}
