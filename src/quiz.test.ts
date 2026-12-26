import { createClient } from "@libsql/client";
import { beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import * as schema from "./db/schema";
import { createQuiz } from "./quiz";

const call = { toolCallId: "call", messages: [], context: {} };
let database: ReturnType<typeof drizzle<typeof schema>>;
let sent: Array<{ chatId: number; text: string; buttons: string[] }>;

beforeEach(async () => {
    database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });
    sent = [];
    await database.insert(schema.friends).values([
        { name: "Kris", handle: "@kris", chatId: 1, approved: true },
        { name: "Ales", handle: "ales", chatId: 2, approved: true },
        { name: "Pizza", handle: "PizzaChips", chatId: 3, approved: true },
        { name: "Stranger", handle: "stranger", chatId: 4, approved: false },
    ]);
});

/** A quiz whose Telegram is a list, so nothing is sent. Each call stands for one process. */
const start = () => createQuiz({
    database,
    telegram: {
        sendQuiz: async (chatId, text, buttons) => (sent.push({ chatId, text, buttons: buttons.map(({ data }) => data) }), 100 + chatId),
    },
});

async function sendQuiz(quiz = start()) {
    const drafted = await quiz.tools.manageQuiz.execute!({
        action: "draft", question: "Který sýr je z Holandska?", options: ["Eidam", "Gouda", "Hermelín", "Niva"], correct: "B",
    }, call) as { quizId: number; preview: string };
    return { quizId: drafted.quizId, preview: drafted.preview, result: await quiz.tools.manageQuiz.execute!({ action: "send", quizId: drafted.quizId }, call) };
}

describe("subscribing", () => {
    test("is only for approved friends, and never for PizzaChips", async () => {
        const quiz = start();
        expect(await quiz.subscribe(1, "kris")).toContain("přihlášený");
        expect(await quiz.subscribe(4, "stranger")).toContain("jen pro schválené");
        expect(await quiz.subscribe(99, "nobody")).toContain("jen pro schválené");
        expect(await quiz.subscribe(3, "PizzaChips")).toContain("nemůžu");
        // A new handle doesn't help, and neither does someone else's record with that live username.
        expect(await quiz.subscribe(2, "pizzachips")).toContain("nemůžu");
        expect(await database.select().from(schema.quizSubscribers)).toEqual([expect.objectContaining({ chatId: 1 })]);
    });
});

describe("a quiz", () => {
    test("goes out once, after the owner's tap on its preview, to subscribers only and never to PizzaChips", async () => {
        const quiz = start();
        await quiz.subscribe(1, "kris");
        await quiz.subscribe(2, "ales");
        // Even a subscription that got into the table some other way doesn't reach them.
        await database.insert(schema.quizSubscribers).values([{ chatId: 3 }, { chatId: 4 }]);
        const drafted = await quiz.tools.manageQuiz.execute!({
            action: "draft", question: "Který sýr je z Holandska?", options: ["Eidam", "Gouda", "Hermelín", "Niva"], correct: "B",
        }, call) as { quizId: number; preview: string };
        expect(drafted.preview).toContain("B) Gouda ✅");
        expect(drafted.preview).toContain("Goes to 2: Kris (@kris), Ales (@ales)");
        expect(sent).toEqual([]);

        const send = { action: "send" as const, quizId: drafted.quizId };
        expect(await quiz.approval.manageQuiz(send)).toBe("user-approval");
        expect(await quiz.describeCall(send)).toContain("B) Gouda ✅");
        expect(await quiz.tools.manageQuiz.execute!(send, call)).toEqual({ quizId: drafted.quizId, sentTo: ["Kris", "Ales"], failed: [] });
        expect(sent.map(({ chatId }) => chatId)).toEqual([1, 2]);
        expect(sent[0]!.buttons).toEqual([0, 1, 2, 3].map((index) => `quiz:${drafted.quizId}:${index}`));

        expect(await quiz.approval.manageQuiz(send)).toMatchObject({ type: "denied" });
        expect(await quiz.tools.manageQuiz.execute!(send, call)).toMatchObject({ error: expect.stringContaining("already sent") });
        expect(sent).toHaveLength(2);
    });

    test("takes one answer per player from the chat it went to, scores it and shows the owner who answered what", async () => {
        await start().subscribe(1, "kris");
        await start().subscribe(2, "ales");
        const { quizId } = await sendQuiz();
        const quiz = start();

        expect((await quiz.answer(`quiz:${quizId}:1`, { senderId: 4, chatId: 4 })).toast).toContain("nepatří");
        expect((await quiz.answer(`quiz:${quizId}:1`, { senderId: 4, chatId: 1 })).toast).toContain("nefunguje");
        // Telegram can deliver a tap twice, at the same time.
        const taps = await Promise.all([quiz.answer(`quiz:${quizId}:1`, { senderId: 1, chatId: 1 }), quiz.answer(`quiz:${quizId}:0`, { senderId: 1, chatId: 1 })]);
        expect(taps.filter(({ edit }) => edit)).toHaveLength(1);
        expect(taps.map(({ toast }) => toast)).toContain("Tenhle kvíz už máš zodpovězený.");
        const wrong = await quiz.answer(`quiz:${quizId}:3`, { senderId: 2, chatId: 2 });
        expect(wrong.edit).toMatchObject({ chatId: 2, messageId: 102, text: expect.stringContaining("Správně bylo B) Gouda") });

        // After a restart, the answers and scores are still there and still count once.
        const restarted = start();
        expect((await restarted.answer(`quiz:${quizId}:1`, { senderId: 2, chatId: 2 })).toast).toContain("už máš");
        expect(await restarted.tools.manageQuiz.execute!({ action: "results" }, call)).toMatchObject({ answered: 2, sentTo: 2 });
        const results = await restarted.tools.manageQuiz.execute!({ action: "results", quizId }, call) as { answers: string[] };
        expect(results.answers.join("\n")).toMatch(/Kris: [AB]\) \w+ [✅❌]\nAles: D\) Niva ❌/);
        expect(await restarted.scoreboard()).toMatch(/1\. Kris — [01] 🧀/);
    });

    test("can go to chosen friends only, joined or not, never to one who left or PizzaChips, and never to everyone instead", async () => {
        const quiz = start();
        await database.insert(schema.friends).values({ name: "Out", handle: "out", chatId: 5, approved: true });
        await quiz.subscribe(5, "out");
        await quiz.unsubscribe(5);
        // Someone joined, who must not get a quiz meant for others.
        await database.insert(schema.friends).values({ name: "Joined", handle: "joined", chatId: 6, approved: true });
        await quiz.subscribe(6, "joined");
        const ids = new Map((await database.select().from(schema.friends)).map(({ name, id }) => [name, id]));
        const pick = (...names: string[]) => names.map((name) => ids.get(name)!);
        const drafted = await quiz.tools.manageQuiz.execute!({
            action: "draft", question: "Který sýr je z Holandska?", options: ["Eidam", "Gouda", "Hermelín", "Niva"], correct: "B",
        }, call) as { quizId: number };

        const nobody = { action: "send" as const, quizId: drafted.quizId, friendIds: pick("Pizza", "Out", "Stranger") };
        expect(await quiz.approval.manageQuiz(nobody)).toMatchObject({ type: "denied", reason: expect.stringContaining("isn't sent to anyone else") });
        expect(await quiz.tools.manageQuiz.execute!(nobody, call)).toMatchObject({ error: expect.stringContaining("nothing was sent") });
        expect(sent).toEqual([]);

        const chosen = { action: "send" as const, quizId: drafted.quizId, friendIds: pick("Kris", "Ales", "Pizza", "Out", "Stranger") };
        const preview = await quiz.describeCall(chosen);
        expect(preview).toContain("Goes only to the chosen 2: Kris (@kris), Ales (@ales)");
        expect(preview).toContain("Pizza (never gets quizzes), Out (left with /unquiz)");
        expect(preview).toContain("(not an approved friend)");
        expect(await quiz.approval.manageQuiz(chosen)).toBe("user-approval");
        expect(await quiz.tools.manageQuiz.execute!(chosen, call)).toMatchObject({ sentTo: ["Kris", "Ales"] });
        expect(sent.map(({ chatId }) => chatId)).toEqual([1, 2]);
        expect(sent[0]!.text).toContain("A) Eidam\nB) Gouda\nC) Hermelín\nD) Niva");
        // Joining didn't change, and they answer and score like anyone.
        expect((await database.select().from(schema.quizSubscribers)).map(({ chatId }) => chatId)).toEqual([6]);
        expect((await quiz.answer(`quiz:${drafted.quizId}:1`, { senderId: 2, chatId: 2 })).toast).toContain("+1");
        expect((await quiz.answer(`quiz:${drafted.quizId}:1`, { senderId: 6, chatId: 6 })).toast).toContain("nepatří");
    });

    test("stops reaching someone who left with /unquiz, who keeps their cheese", async () => {
        const quiz = start();
        await quiz.subscribe(1, "kris");
        const first = await sendQuiz(quiz);
        await quiz.answer(`quiz:${first.quizId}:1`, { senderId: 1, chatId: 1 });
        expect(await quiz.unsubscribe(1)).toContain("Odhlášeno");
        sent = [];
        expect((await sendQuiz(quiz)).result).toMatchObject({ sentTo: [] });
        expect(sent).toEqual([]);
        expect(await quiz.scoreboard()).toContain("1. Kris — 1 🧀");
    });
});
