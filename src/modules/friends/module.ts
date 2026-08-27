/**
 * The people half of the notebook.
 *
 * Owns the per-person lists and, for the picker, the answer to "which shared
 * packs suit this person" — supplied as data (`scopePacks`) rather than by
 * reaching into the notebook module. See `TopicPool` in `core/modules.ts`.
 */

import { sendJson } from "../../core/http.js";
import type { ModuleDef } from "../../core/modules.js";
import { friendView, loadFriend, loadFriends, cardsOf, peopleView } from "./friends.js";
import { decorate, loadMarks } from "../../core/marks.js";
import { printPeople } from "./print.js";

export const friendsModule: ModuleDef = {
  id: "friends",
  title: "Friends",

  pages: [
    { paths: ["/friends"], file: "friends.html" },
    { paths: ["/friend"], file: "friend.html" },
  ],
  nav: [{ label: "Friends", href: "/friends", page: "friends", icon: "🧑‍🤝‍🧑" }],

  routes: [
    {
      method: "GET",
      paths: ["/api/friends"],
      async handle({ res }) {
        sendJson(res, 200, await peopleView());
      },
    },
    {
      method: "GET",
      paths: ["/api/friend"],
      async handle({ res, url }) {
        const id = url.searchParams.get("id");
        if (!id) {
          sendJson(res, 400, { error: "Expected ?id=<friend>" });
          return;
        }
        const view = await friendView(id);
        if (!view) {
          sendJson(res, 404, { error: `No one called "${id}"` });
          return;
        }
        sendJson(res, 200, view);
      },
    },
  ],

  /**
   * This person's own topics, and the packs they draw from.
   *
   * With no friend scoped, contributes NOTHING — which is the point rather than
   * an omission. A topic written for one person ("did the move go through?") is
   * meaningless offered at random, because the picker cannot say who moved. So
   * personal topics surface only when you have said who you are with, and an
   * unscoped draw is the shared shelf alone.
   *
   * An empty `packs` list becomes `undefined` rather than `[]`: a person with no
   * packs named has expressed no preference, and should draw from the whole
   * shelf. `[]` would mean "endorses nothing" and leave the picker with only
   * their handful of personal topics.
   */
  async topics(scope) {
    // Browsing, not drawing: hand over everyone's topics so a starred personal
    // one can be resolved back to its text. See `TopicScope.all`.
    if (scope.all) {
      const [{ friends }, marks] = await Promise.all([loadFriends(), loadMarks()]);
      return { cards: decorate(friends.flatMap(cardsOf), marks) };
    }

    if (!scope.friend) return { cards: [] };

    const [friend, marks] = await Promise.all([loadFriend(scope.friend), loadMarks()]);
    if (!friend) return { cards: [] };

    return {
      cards: decorate(cardsOf(friend), marks),
      scopePacks: friend.packs.length > 0 ? friend.packs : undefined,
      scopeLabel: friend.name,
      // The one place the `avoid` list is genuinely load-bearing: the picker is
      // the screen open in your hand mid-conversation, and a caution the holder
      // has to navigate to is a caution read afterwards.
      avoid: friend.avoid,
    };
  },

  commands: [
    {
      name: "friends",
      summary: "list the people in the notebook",
      async run({ args }) {
        const view = await peopleView();
        if (args.json) console.log(JSON.stringify(view, null, 2));
        else printPeople(view);
      },
    },
  ],
};
