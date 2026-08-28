/**
 * One topic, rendered.
 *
 * The same component in both places it appears — the picker's single big card
 * and the list rows on the shelf and on a person's page — because they are the
 * same object at two sizes, and two components would be two chances for the
 * follow-ups to be shown in one and forgotten in the other.
 */

import { useState } from "react";
import { setMark } from "../lib/api";
import { ago } from "../lib/format";
import type { TopicCard as Card } from "../lib/types";
import "./TopicCard.css";

interface Props {
  card: Card;
  /** The picker's presentation: bigger type, ruled paper, deal animation. */
  big?: boolean;
  /** Hide the source line — redundant inside a pack, where every card shares it. */
  hideSource?: boolean;
  /**
   * Offer the "used it" toggle on the card itself.
   *
   * On the picker rather than everywhere, and on the CARD rather than in the row
   * of buttons under it: that row is Back and Next and nothing else, because the
   * moment a third button joins two navigation buttons a thumb has to aim.
   */
  showUsed?: boolean;
  /** Told when a star lands, so a page holding a list can update its own copy
   *  without re-fetching the whole thing. */
  onStar?: (ref: string, starred: boolean) => void;
  /** The same, for the used mark. */
  onUsed?: (ref: string, used: boolean) => void;
}

export default function TopicCard({
  card,
  big,
  hideSource,
  showUsed,
  onStar,
  onUsed,
}: Props) {
  // Optimistic, because a star is a 200ms round trip and a control that waits
  // for one feels broken. `saving` blocks a double-tap from racing itself; a
  // failure puts the star back where it was and says so.
  const [starred, setStarred] = useState(card.starred);
  // Seeded from the stored date rather than from "did you tap it just now": a
  // topic with a used date IS marked used, and showing it unmarked would invite
  // a tap that writes today over the date the picker is actually resting on.
  const [used, setUsed] = useState(Boolean(card.usedAt));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  async function toggleStar() {
    const next = !starred;
    setStarred(next);
    setSaving(true);
    setFailed(false);
    try {
      await setMark(card.ref, { starred: next });
      onStar?.(card.ref, next);
    } catch {
      setStarred(!next);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  async function toggleUsed() {
    const next = !used;
    setUsed(next);
    setSaving(true);
    setFailed(false);
    try {
      await setMark(card.ref, { used: next });
      onUsed?.(card.ref, next);
    } catch {
      setUsed(!next);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  const classes = ["topic", big ? "big ruled margined dealt" : ""].filter(Boolean).join(" ");

  return (
    <article className={classes} key={card.ref}>
      {/*
        Always rendered, even when the source label is suppressed. The star lives
        in this row, and hiding the row on a pack page — where every card shares
        one source and the label is noise — took the star with it, leaving the
        one screen built for going through a pack and marking the good ones with
        no way to mark anything.
      */}
      <div className="from">
        {hideSource ? null : (
          <>
            <span className="emoji" aria-hidden="true">
              {card.sourceEmoji ?? "📓"}
            </span>
            <span>{card.sourceTitle}</span>
          </>
        )}
        <span className="end">
            {/* "asked 3 weeks ago" is the single most useful thing on the card
                after the sentence itself: it is what stops you asking someone
                the same question twice and looking like you weren't listening
                the first time. */}
          {card.usedAt ? <span className="faint">asked {ago(card.usedAt)}</span> : null}
          {showUsed ? (
            <button
              type="button"
              className={`used-btn${used ? " on" : ""}`}
              disabled={saving}
              aria-pressed={used}
              aria-label={used ? "Not asked after all" : "Used it"}
              title="Mark it used, so it won't come back for six weeks"
              onClick={toggleUsed}
            >
              {used ? "✓ Used" : "Used it"}
            </button>
          ) : null}
          <button
            type="button"
            className={`star-btn${starred ? " on" : ""}`}
            disabled={saving}
            aria-pressed={starred}
            aria-label={starred ? "Remove star" : "Star this topic"}
            title={starred ? "Starred — comes up more often" : "Star it"}
            onClick={toggleStar}
          >
            {starred ? "★" : "☆"}
          </button>
        </span>
      </div>

      <p className="opener">{card.topic.opener}</p>

      {card.topic.followups && card.topic.followups.length > 0 ? (
        <ul className="next">
          {card.topic.followups.map((followup) => (
            <li key={followup}>{followup}</li>
          ))}
        </ul>
      ) : null}

      {failed ? <div className="err">Couldn&rsquo;t save that star.</div> : null}
    </article>
  );
}
