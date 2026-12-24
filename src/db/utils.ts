import { eq, getTableColumns, getTableName } from "drizzle-orm";
import { db } from "./client";
import {
    debtors,
    fridgeItems,
    friends,
    scheduledMessages,
    todos,
    videoIdeas,
    whatFriendsWantFromMe,
} from "./schema";

/** Tables the owner's assistant can work with, by the name the model uses. */
export const assistantTables = {
    debtors,
    video_ideas: videoIdeas,
    todos,
    friends,
    whatFriendsWantFromMe,
    scheduledMessages,
    fridgeItems,
};

export type AssistantTable = keyof typeof assistantTables;

export const assistantTableNames = Object.keys(assistantTables) as [AssistantTable, ...AssistantTable[]];

export function describeTables() {
    return Object.fromEntries(
        Object.entries(assistantTables).map(([name, table]) => [name, {
            tableName: getTableName(table),
            columns: Object.fromEntries(
                Object.entries(getTableColumns(table)).map(([columnName, column]) => [columnName, {
                    type: column.dataType,
                    notNull: column.notNull,
                    primaryKey: column.primary,
                    hasDefault: column.hasDefault,
                }]),
            ),
        }]),
    );
}

export async function getUserFriendRecord(chatId: number) {
    const [record] = await db.select().from(friends).where(eq(friends.chatId, chatId)).limit(1);
    return record;
}
