/**
 * One topic set directly on a full-screen sheet of warm writing paper.
 *
 * Pure Presentation Layer component: renders only the single spoken English
 * opener on solid writing paper (`var(--paper)`) with zero stamps, buttons,
 * tags, or small print.
 */

import type { TopicCard as Card } from "../lib/types";
import "./TopicCard.css";

interface Props {
  card: Card;
}

export default function TopicCard({ card }: Props) {
  return (
    <article className="topic">
      <div className="topic-body">
        <p className="opener">{card.topic.opener}</p>
      </div>
    </article>
  );
}
