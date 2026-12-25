/** Returns a function that runs the tasks it is given one at a time, in the order they came in. */
export function createQueue() {
    let last: Promise<unknown> = Promise.resolve();
    return <T>(task: () => Promise<T>): Promise<T> => {
        const result = last.then(task);
        last = result.catch(() => {});
        return result;
    };
}
