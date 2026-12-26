import { tool } from "ai";
import { and, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "./db/client";
import { friends, quizAnswers, quizDeliveries, quizOptOuts, quizSubscribers, quizzes } from "./db/schema";

export const QUIZ_TITLE = "Sýrový kvíz 🧀";
const LETTERS = ["A", "B", "C", "D"] as const;
/** Never get a quiz, whatever the tables say. Compared with Telegram handles, without @ and case. */
const EXCLUDED_HANDLES = new Set(["pizzachips"]);
const isExcluded = (handle?: string | null) => !!handle && EXCLUDED_HANDLES.has(handle.replace(/^@/, "").toLowerCase());
const CALLBACK = /^quiz:(\d+):([0-3])$/;

/** How the quiz reaches Telegram. Tests replace it, so nothing is sent while trying it. */
export interface QuizTelegram {
    /** Sends a question with its answer buttons and returns the message's ID. */
    sendQuiz(chatId: number, text: string, buttons: Array<{ text: string; data: string }>): Promise<number>;
}

const quizInput = z.object({
    action: z.enum(["draft", "send", "results"]).describe(
        "'draft' saves a quiz and returns its preview, which you show the owner. 'send' sends a draft, only once the owner explicitly asked "
        + "for that, to everyone who joined with /quiz or, with friendIds, to just those friends; the owner then confirms the final preview "
        + "with a tap. 'results' shows who answered what.",
    ),
    quizId: z.number().int().optional().describe("For 'send', and for 'results' (the latest sent quiz without it)."),
    friendIds: z.array(z.number().int()).min(1).max(50).optional().describe(
        "For 'send' to chosen friends only: their IDs in the friends table, when the owner named who should get it. They needn't have joined "
        + "with /quiz, and joining isn't changed. Friends who left with /unquiz are skipped, and nobody else is added. Leave it out to send to everyone who joined.",
    ),
    question: z.string().trim().min(1).max(300).optional().describe("For 'draft': the owner's question, as they wrote it."),
    options: z.array(z.string().trim().min(1).max(100)).length(4).optional().describe("For 'draft': exactly 4 answers, in the order A to D."),
    correct: z.enum(LETTERS).optional().describe("For 'draft': the letter of the right answer, as the owner chose it."),
});
type QuizInput = z.infer<typeof quizInput>;

const option = (options: string[], index: number) => `${LETTERS[index]}) ${options[index]}`;

/** The cheese quiz: subscriptions, the owner's quizzes, one atomic answer per player, and the scores counted from them. */
export function createQuiz({ database, telegram }: { database: Database; telegram: QuizTelegram }) {
    /**
     * Who a quiz goes to. Without `friendIds`, approved friends who joined with /quiz. With them, exactly those approved friends,
     * joined or not, and nobody else: never one who left with /unquiz, never an excluded one, and no falling back to everyone.
     */
    async function audience(friendIds?: number[]) {
        if (!friendIds) {
            const joined = await database.select({ chatId: friends.chatId, name: friends.name, handle: friends.handle })
                .from(quizSubscribers)
                .innerJoin(friends, and(eq(friends.chatId, quizSubscribers.chatId), eq(friends.approved, true)));
            return { chosen: false, people: joined.filter(({ handle }) => !isExcluded(handle)), skipped: [] as string[] };
        }
        const rows = await database.select().from(friends).where(inArray(friends.id, friendIds));
        const left = new Set((await database.select({ chatId: quizOptOuts.chatId }).from(quizOptOuts)).map(({ chatId }) => chatId));
        const people: Array<{ chatId: number; name: string; handle: string }> = [];
        const skipped: string[] = [];
        for (const id of new Set(friendIds)) {
            const friend = rows.find((row) => row.id === id);
            if (!friend?.approved) {
                skipped.push(`#${id} (not an approved friend)`);
            } else if (isExcluded(friend.handle)) {
                skipped.push(`${friend.name} (never gets quizzes)`);
            } else if (left.has(friend.chatId)) {
                skipped.push(`${friend.name} (left with /unquiz)`);
            } else {
                people.push(friend);
            }
        }
        return { chosen: true, people, skipped };
    }

    async function findQuiz(quizId: number | undefined) {
        const [quiz] = await database.select().from(quizzes).where(eq(quizzes.id, quizId ?? -1));
        if (!quiz) {
            throw new Error(`There is no quiz #${quizId}.`);
        }
        return quiz;
    }

    /** What the owner sees before sending: the question, the right answer, and exactly who gets it. */
    async function preview(quizId: number | undefined, friendIds?: number[]): Promise<string> {
        const quiz = await findQuiz(quizId);
        const { chosen, people, skipped } = await audience(friendIds);
        // Some handles were saved with their @.
        const names = people.map(({ name, handle }) => `${name} (@${handle.replace(/^@/, "")})`).join(", ");
        return [
            `${QUIZ_TITLE} #${quiz.id}`,
            quiz.question,
            quiz.options.map((_, index) => `${option(quiz.options, index)}${index === quiz.correct ? " ✅" : ""}`).join("\n"),
            people.length > 0
                ? `Goes ${chosen ? "only to the chosen" : "to"} ${people.length}: ${names}`
                : chosen ? "None of the chosen friends can get it, so it can't be sent." : "Nobody has subscribed with /quiz yet, so it would go to nobody.",
            ...(skipped.length > 0 ? [`Skipped: ${skipped.join(", ")}`] : []),
        ].join("\n\n");
    }

    async function draft({ question, options, correct }: QuizInput) {
        if (!question || !options || !correct) {
            throw new Error("A draft needs the question, exactly 4 options and the letter of the right one.");
        }
        const [quiz] = await database.insert(quizzes).values({ question, options, correct: LETTERS.indexOf(correct) }).returning();
        return {
            quizId: quiz!.id,
            preview: await preview(quiz!.id),
            note: "Show the owner this preview. Send it only when they explicitly ask, and they confirm it once more with a tap.",
        };
    }

    async function send(quizId: number | undefined, friendIds?: number[]) {
        const { chosen, people } = await audience(friendIds);
        if (chosen && people.length === 0) {
            throw new Error("None of the chosen friends can get this quiz, so nothing was sent.");
        }
        // Claimed first, so a quiz goes out once, even if the run resumes twice or the bot restarts.
        const [quiz] = await database.update(quizzes).set({ sentAt: new Date() })
            .where(and(eq(quizzes.id, quizId ?? -1), isNull(quizzes.sentAt))).returning();
        if (!quiz) {
            throw new Error(`Quiz #${quizId} doesn't exist or was already sent.`);
        }
        // The answers in full as well, because Telegram cuts long button labels.
        const text = `${QUIZ_TITLE}\n\n${quiz.question}\n\n${quiz.options.map((_, index) => option(quiz.options, index)).join("\n")}\n\nOdpověz tlačítkem níže.`;
        const buttons = quiz.options.map((_, index) => ({ text: option(quiz.options, index), data: `quiz:${quiz.id}:${index}` }));
        const sent: string[] = [];
        const failed: string[] = [];
        for (const { chatId, name } of people) {
            try {
                const messageId = await telegram.sendQuiz(chatId, text, buttons);
                await database.insert(quizDeliveries).values({ quizId: quiz.id, chatId, messageId });
                sent.push(name);
            } catch {
                failed.push(name);
            }
        }
        return { quizId: quiz.id, sentTo: sent, failed };
    }

    async function results(quizId: number | undefined) {
        const [latest] = quizId === undefined
            ? await database.select().from(quizzes).where(sql`${quizzes.sentAt} is not null`).orderBy(desc(quizzes.id)).limit(1)
            : [await findQuiz(quizId)];
        if (!latest) {
            return { note: "No quiz has been sent yet." };
        }
        const delivered = await database.select({ chatId: quizDeliveries.chatId, name: friends.name })
            .from(quizDeliveries).leftJoin(friends, eq(friends.chatId, quizDeliveries.chatId))
            .where(eq(quizDeliveries.quizId, latest.id));
        const answers = await database.select().from(quizAnswers).where(eq(quizAnswers.quizId, latest.id));
        const byChat = new Map(answers.map((answer) => [answer.chatId, answer]));
        return {
            quiz: `#${latest.id} ${latest.question}`,
            rightAnswer: option(latest.options, latest.correct),
            answers: delivered.map(({ chatId, name }) => {
                const answer = byChat.get(chatId);
                return `${name ?? chatId}: ${answer ? `${option(latest.options, answer.choice)} ${answer.correct ? "✅" : "❌"}` : "no answer yet"}`;
            }),
            correct: answers.filter((answer) => answer.correct).length,
            answered: answers.length,
            sentTo: delivered.length,
        };
    }

    /** Cheese per player: one for each right answer, nothing taken for a wrong one. */
    async function cheeseOf(chatIds?: number[]) {
        const cheese = sql<number>`sum(${quizAnswers.correct})`.mapWith(Number);
        return database.select({ chatId: quizAnswers.chatId, cheese, answered: count() }).from(quizAnswers)
            .where(chatIds ? inArray(quizAnswers.chatId, chatIds) : undefined)
            .groupBy(quizAnswers.chatId).orderBy(desc(cheese));
    }

    return {
        tools: {
            manageQuiz: tool({
                description: `${QUIZ_TITLE}: quizzes the owner writes for friends who subscribed with /quiz. Only when the owner explicitly asks for one; never by yourself. `
                    + "The owner writes the question and picks the right answer. If they give only the right answer, suggest 3 plausible wrong ones in Czech and let them check before drafting.",
                inputSchema: quizInput,
                execute: async (input) => {
                    try {
                        switch (input.action) {
                            case "draft":
                                return await draft(input);
                            case "send":
                                return await send(input.quizId, input.friendIds);
                            case "results":
                                return await results(input.quizId);
                        }
                    } catch (error) {
                        return { error: error instanceof Error ? error.message : String(error) };
                    }
                },
            }),
        },

        /** Sending always needs the owner's tap on the final preview. */
        approval: {
            manageQuiz: async (input: QuizInput) => {
                if (input.action !== "send") {
                    return undefined;
                }
                const quiz = await findQuiz(input.quizId).catch(() => undefined);
                if (!quiz || quiz.sentAt) {
                    return { type: "denied" as const, reason: quiz ? `Quiz #${quiz.id} was already sent.` : `There is no quiz #${input.quizId}.` };
                }
                const { chosen, people, skipped } = await audience(input.friendIds);
                return chosen && people.length === 0
                    ? { type: "denied" as const, reason: `None of the chosen friends can get it: ${skipped.join(", ")}. It isn't sent to anyone else instead.` }
                    : "user-approval" as const;
            },
        },

        /** The approval message, from the database rather than the model's account. */
        async describeCall(input: QuizInput): Promise<string> {
            return `Send this quiz?\n\n${await preview(input.quizId, input.friendIds)}`;
        },

        async subscribe(chatId: number, username?: string): Promise<string> {
            const [friend] = await database.select().from(friends).where(eq(friends.chatId, chatId));
            if (!friend?.approved) {
                return `${QUIZ_TITLE} je jen pro schválené kamarády.`;
            }
            if (isExcluded(friend.handle) || isExcluded(username)) {
                return "Tohle ti bohužel nabídnout nemůžu.";
            }
            await database.batch([
                database.insert(quizSubscribers).values({ chatId }).onConflictDoNothing(),
                database.delete(quizOptOuts).where(eq(quizOptOuts.chatId, chatId)),
            ]);
            return `Jsi přihlášený do kvízu ${QUIZ_TITLE}! Za každou správnou odpověď dostaneš 🧀. Skóre ukáže /score, odhlásíš se přes /unquiz.`;
        },

        async unsubscribe(chatId: number): Promise<string> {
            // Remembered, so that not even a quiz the owner sends to chosen friends reaches them.
            await database.batch([
                database.delete(quizSubscribers).where(eq(quizSubscribers.chatId, chatId)),
                database.insert(quizOptOuts).values({ chatId }).onConflictDoNothing(),
            ]);
            return "Odhlášeno, kvízy ti už posílat nebudu. Tvůj sýr ti zůstává. Zpátky se přihlásíš přes /quiz.";
        },

        async scoreboard(): Promise<string> {
            const scores = await cheeseOf();
            if (scores.length === 0) {
                return `${QUIZ_TITLE}\n\nZatím nikdo nemá žádný sýr.`;
            }
            const names = new Map((await database.select({ chatId: friends.chatId, name: friends.name }).from(friends)
                .where(inArray(friends.chatId, scores.map(({ chatId }) => chatId)))).map(({ chatId, name }) => [chatId, name]));
            return [
                `${QUIZ_TITLE}: žebříček`,
                ...scores.map(({ chatId, cheese }, index) => `${index + 1}. ${names.get(chatId) ?? "?"} — ${cheese} 🧀`),
            ].join("\n");
        },

        /**
         * A tap on an answer button. Only the chat the quiz was sent to may answer, from that chat, and only once:
         * the answer is one insert that a second tap, a repeated callback or a restart can't repeat.
         */
        async answer(data: string, { senderId, chatId }: { senderId?: number; chatId?: number }): Promise<{ toast: string; edit?: { chatId: number; messageId: number; text: string } }> {
            const [, quizId, choice] = data.match(CALLBACK) ?? [];
            if (quizId === undefined || choice === undefined || senderId === undefined || senderId !== chatId) {
                return { toast: "Tohle tlačítko nefunguje." };
            }
            const [delivery] = await database.select().from(quizDeliveries)
                .where(and(eq(quizDeliveries.quizId, Number(quizId)), eq(quizDeliveries.chatId, senderId)));
            if (!delivery) {
                return { toast: "Tenhle kvíz ti nepatří." };
            }
            const quiz = await findQuiz(delivery.quizId);
            const picked = Number(choice);
            const correct = picked === quiz.correct;
            const [saved] = await database.insert(quizAnswers).values({ quizId: quiz.id, chatId: senderId, choice: picked, correct })
                .onConflictDoNothing().returning();
            if (!saved) {
                return { toast: "Tenhle kvíz už máš zodpovězený." };
            }
            const [score] = await cheeseOf([senderId]);
            const verdict = correct
                ? `✅ Správně! +1 🧀 (celkem ${score?.cheese ?? 1})`
                : `❌ Bohužel. Správně bylo ${option(quiz.options, quiz.correct)}. Sýr ti nic neubylo (celkem ${score?.cheese ?? 0} 🧀).`;
            return {
                toast: correct ? "Správně! +1 🧀" : "Bohužel špatně",
                edit: {
                    chatId: senderId,
                    messageId: delivery.messageId,
                    text: `${QUIZ_TITLE}\n\n${quiz.question}\n\nTvoje odpověď: ${option(quiz.options, picked)}\n${verdict}`,
                },
            };
        },
    };
}
