// Shortens the slowest waits for the model. Most replies take 3 to 15 s, but about 1 in 17 takes 30 s or more, for the same prompt that is quick
// another time. So when a reply is later than usual, or the call breaks, the same question is asked once more and the first usable reply counts.
// Never more than one extra call, and never past the time limit the first one had. A reply that comes on time costs nothing extra.
import type { z } from "@hatch/space-sdk";

type Options<T extends z.ZodTypeAny> = { schema: T; system: string; timeout_secs: number };
export type Model = { complete<T extends z.ZodTypeAny>(prompt: string, options: Options<T>): Promise<z.output<T>> };
const LEAST = 3; // seconds. With less time left, a second call couldn't answer anyway

// late: seconds before the second call. said: told when there was one, and whether its reply was the one used
export function steady(model: Model, late: number, said: (won: boolean) => void = () => {}): Model {
  return {
    complete: (prompt, options) => new Promise((resolve, reject) => {
      const start = Date.now(); let open = 1, again = false, done = false, timer: ReturnType<typeof setTimeout> | undefined;
      const ask = (second: boolean, secs: number) => {
        // Inside a then, so a model that throws at once counts as a failed call too
        Promise.resolve().then(() => model.complete(prompt, { ...options, timeout_secs: secs })).then((reply) => {
          if (done) return;
          done = true; clearTimeout(timer); if (again) said(second); resolve(reply);
        }, (error) => {
          open--; if (done) return;
          if (!again) more();
          if (!open) { done = true; clearTimeout(timer); if (again) said(false); reject(error); }
        });
      };
      const more = () => {
        clearTimeout(timer); const left = options.timeout_secs - (Date.now() - start) / 1000;
        if (again || done || left < LEAST) return;
        again = true; open++; ask(true, Math.floor(left));
      };
      timer = setTimeout(more, late * 1000);
      ask(false, options.timeout_secs);
    }),
  };
}
