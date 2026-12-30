import { afterEach, expect, test } from "vitest";
import { CARD_MAX_HEIGHT } from "../../src/renderer/src/design/cards/ResponseCard";
import styles from "../../src/renderer/src/design/styles.css?inline";

/**
 * The captain's ask for laptop windows ("we can better squeeze the top and
 * bottom white space ... so we can free up more real estate for the card
 * body") and the approved rule for it: for every page height from 400 px to
 * 1,600 px, read from the app's own stylesheet in a real page of that
 * height,
 * - a taller window never gives a card less room;
 * - a card never gets less room than the earlier rule gave it, which gave
 *   its air back only below 864 px;
 * - from 1,248 px tall the room is exactly what it was.
 */
const FROM = 400;
const TO = 1600;
const EARLIER = "clamp(0px, 864px - 100vh, 144px)";
/** Chromium lays boxes out in 1/64 px. */
const LAYOUT_UNIT = 1 / 64;

const pages: HTMLIFrameElement[] = [];
afterEach(() => {
  for (const page of pages.splice(0)) page.remove();
});

function roomOf(squeeze?: string): (height: number) => number {
  const page = document.createElement("iframe");
  page.style.cssText = "position: fixed; top: 0; left: 0; width: 1200px; border: 0;";
  document.body.append(page);
  pages.push(page);
  const inside = page.contentDocument as Document;
  const sheet = inside.createElement("style");
  sheet.textContent = styles;
  const card = inside.createElement("div");
  card.style.cssText = `position: absolute; width: 1px; height: ${CARD_MAX_HEIGHT};`;
  inside.head.append(sheet);
  inside.body.append(card);
  if (squeeze) inside.documentElement.style.setProperty("--stage-squeeze", squeeze);
  return (height) => {
    page.style.height = `${height}px`;
    return card.getBoundingClientRect().height;
  };
}

test("a card's room follows the window at every height", () => {
  const now = roomOf();
  const earlier = roomOf(EARLIER);
  const wrong: string[] = [];
  let shorter = 0;
  for (let height = FROM; height <= TO; height += 1) {
    const room = now(height);
    const before = earlier(height);
    if (room < shorter - LAYOUT_UNIT) wrong.push(`${height}: ${room} after ${shorter}`);
    if (room < before - LAYOUT_UNIT) wrong.push(`${height}: ${room}, was ${before}`);
    if (height >= 1248 && Math.abs(room - before) > LAYOUT_UNIT)
      wrong.push(`${height}: ${room}, not ${before}`);
    shorter = room;
  }
  expect(wrong).toEqual([]);
  // The captain's own window, 915 px at Size 110%: 832 px to the page, all 144 px given back.
  expect(now(832) - earlier(832)).toBeCloseTo(112, 1);
});
