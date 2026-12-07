/** Saving the user's answer to an offer. */
import { readOffer, REVIEW_STOP_AFTER, save } from "./store.js";
/** Save the user's answer. Returns the line to show. */
export async function answerOffer(home, id, reply, note, now = new Date()) {
    const o = await readOffer(home, id);
    if (!o)
        return `No offer has the id ${id}. Run: watchful offer list`;
    if (o.review) {
        const last = o.shown[o.shown.length - 1];
        if (last)
            last.reply = reply;
        await save(home, o);
        if (reply === "yes")
            return "Saved: yes. Run the week review now.";
        return `Saved: ${reply}. Offered again in 7 days at the earliest; ` +
            `${REVIEW_STOP_AFTER} offers in a row with no review turn it off. To turn it off now: /watchful:week off`;
    }
    o.answer = { at: now.toISOString(), reply, ...(note ? { note } : {}) };
    switch (reply) {
        case "yes":
            o.status = "done";
            break;
        case "no":
            o.status = "refused";
            break;
        case "later":
            o.status = "later";
            break;
        case "covered":
            o.status = "covered";
            break;
    }
    await save(home, o);
    if (reply === "covered") {
        return `Saved: covered${note ? ` by ${note}` : " by a skill"}. It will not be offered again.`;
    }
    if (o.shown[0]?.reason === "asked" && reply !== "later") {
        return reply === "yes" ? "Saved: the skill you asked for is built." : "Saved: dropped.";
    }
    if (reply === "yes")
        return "Saved: done. It will not be offered again.";
    if (reply === "no")
        return "Saved: refused. It will not be offered again.";
    if (o.skill)
        return "Saved: later. It waits 7 days, then for the next time the routine starts.";
    return o.when
        ? "Saved: later. It waits for the next time it applies."
        : "Saved: later. Run this again with yes or no when you decide.";
}
