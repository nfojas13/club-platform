import { emitKeypressEvents, type Key } from 'node:readline';
import { SetupRefusedError } from './context.js';

export interface Prompter {
  ask(question: string): Promise<string>;
  /** Nothing typed is shown, not even as stars. */
  askHidden(question: string): Promise<string>;
  /** Gives the terminal back (raw mode off), so that Ctrl+C is a signal again. Safe to repeat. */
  close(): void;
}

type Terminal = NodeJS.ReadableStream & {
  readonly readableEnded?: boolean;
  setRawMode?(raw: boolean): unknown;
};

interface Question {
  readonly prompt: string;
  readonly hidden: boolean;
  readonly typed: string[];
  readonly resolve: (answer: string) => void;
  readonly reject: (err: Error) => void;
}

/** How long there must be no input before a question is shown and starts to take input. */
const QUIET_MS = 150;

const cancelledError = () => new SetupRefusedError('Cancelled; nothing was changed.');

/** Control characters other than tab never become part of an answer. */
const isText = (text: string) => text === '\t' || !/\p{Cc}/u.test(text);

/**
 * Questions on a terminal. This is the only thing that echoes: the terminal is in raw mode from
 * start to close, and a character is written only while a visible question is open. The Enter key
 * closes its question at once. The next question is shown, and opens, only after `QUIET_MS` without
 * input, and what arrives before that is dropped unseen: so the rest of a pasted block is dropped as
 * long as no gap inside it is longer than `QUIET_MS`. A part that arrives later than that cannot be
 * told from typing: a visible question would show it (a hidden one never shows anything). An answer
 * always starts empty; there is no history and no clipboard of deleted text. (Readline is not used
 * to edit the line: it handles a whole pasted block before the caller can react, and keeps the rest
 * for the next question.)
 */
export function createPrompter(input: Terminal, output: NodeJS.WritableStream): Prompter {
  let open: Question | undefined;
  let waiting: Question | undefined;
  let timer: NodeJS.Timeout | undefined;
  let immediate: NodeJS.Immediate | undefined;
  let cancelled = false;
  let released = false;
  let afterReturn = false;

  const stopTimers = () => {
    clearTimeout(timer);
    clearImmediate(immediate);
  };

  const openWaiting = () => {
    open = waiting;
    waiting = undefined;
    if (open !== undefined) output.write(open.prompt);
  };

  const waitForQuiet = () => {
    stopTimers();
    timer = setTimeout(() => {
      // One more turn of the event loop, so that input which is already waiting is read first.
      immediate = setImmediate(openWaiting);
    }, QUIET_MS);
  };

  const finish = (): Question | undefined => {
    const question = open;
    open = undefined;
    if (question !== undefined) output.write('\n');
    return question;
  };

  const cancel = () => {
    cancelled = true;
    stopTimers();
    waiting?.reject(cancelledError());
    waiting = undefined;
    finish()?.reject(cancelledError());
  };

  const onKey = (text: string | undefined, key: Key | undefined) => {
    // CR LF is one Enter.
    const secondHalf = afterReturn && key?.name === 'enter';
    afterReturn = key?.name === 'return';
    if (key?.ctrl === true && (key.name === 'c' || key.name === 'd')) return cancel();
    if (waiting !== undefined) return waitForQuiet();
    if (secondHalf || open === undefined) return;
    if (key?.name === 'return' || key?.name === 'enter') {
      const answer = open.typed.join('');
      const question = finish() as Question;
      // Given out one turn later: a Ctrl+C that came in with the Enter still cancels.
      setImmediate(() =>
        cancelled ? question.reject(cancelledError()) : question.resolve(answer),
      );
    } else if (key?.name === 'backspace') {
      if (open.typed.pop() !== undefined && !open.hidden) output.write('\b \b');
    } else if (text !== undefined && key?.ctrl !== true && key?.meta !== true && isText(text)) {
      open.typed.push(text);
      if (!open.hidden) output.write(text);
    }
  };

  emitKeypressEvents(input);
  input.setRawMode?.(true);
  input.on('keypress', onKey);
  input.on('end', cancel);
  input.on('close', cancel);
  input.resume();

  const question = (prompt: string, hidden: boolean): Promise<string> =>
    new Promise((resolve, reject) => {
      if (cancelled || input.readableEnded === true) return reject(cancelledError());
      waiting = { prompt, hidden, typed: [], resolve, reject };
      waitForQuiet();
    });

  return {
    ask: (prompt) => question(prompt, false),
    askHidden: (prompt) => question(prompt, true),
    close: () => {
      if (released) return;
      released = true;
      cancel();
      input.off('keypress', onKey);
      input.off('end', cancel);
      input.off('close', cancel);
      input.setRawMode?.(false);
      input.pause();
    },
  };
}
