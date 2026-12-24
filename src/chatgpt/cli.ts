import { createInterface } from "node:readline/promises";
import { createChatGpt, USAGE_URL } from "./model";
import { chatGptSession } from "./session";
import { startSignIn } from "./sign_in";

const USAGE = `Usage:
  login        Sign in, or sign in again to the same account
  login --new  Register the bot again, for example for a different account
  logout       Sign out and delete the tokens`;

async function login(registerNew: boolean) {
    const { url, finish } = await startSignIn(chatGptSession, { registerNew });
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        console.log("This lets your own chat with the bot use your ChatGPT plan. Guests never use it.\n");
        const answer = await terminal.question(
            "Automations and the morning brief run on a schedule, while you are not in the chat.\n"
            + "May they use your ChatGPT plan too? Otherwise they use the default Mistral model. [y/N] ",
        );
        const allowBackground = /^y(es)?$/i.test(answer.trim());

        console.log(`\n1. Open this link in your browser and sign in:\n\n${url}\n`);
        console.log("2. The browser then fails to open a page at 127.0.0.1. That is expected.");
        const { email } = await finish(
            await terminal.question("   Copy the whole address of that page and paste it here:\n\n"),
            allowBackground,
        );

        console.log(`\nSigned in as ${email ?? "an account without an email address"}.`);
        console.log(`You're using your ChatGPT plan. See and limit what the bot uses: ${USAGE_URL}`);
        console.log(`Automations and the morning brief ${allowBackground ? "use it too" : "do not use it"}.`);
    } finally {
        terminal.close();
    }

    try {
        const models = await createChatGpt(chatGptSession).listModels();
        console.log(`\nSend the bot one of these to choose a model:\n${models.map((id) => `/model chatgpt:${id}`).join("\n")}`);
    } catch (error) {
        console.log(`\nYou can now send the bot /model chatgpt:<model>. ${error instanceof Error ? error.message : ""}`);
    }
}

async function logout() {
    console.log(await chatGptSession.signOut()
        ? "Signed out."
        : "Deleted the tokens, but OpenAI did not confirm that they no longer work. "
            + "To be sure, disconnect the bot in ChatGPT's settings.");
}

const [command, flag] = process.argv.slice(2);
try {
    if (command === "login" && (flag === undefined || flag === "--new")) {
        await login(flag === "--new");
    } else if (command === "logout") {
        await logout();
    } else {
        console.log(USAGE);
    }
} catch (error) {
    // Only the message, so that no request or token ends up in the terminal.
    console.error(`\n${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
}
