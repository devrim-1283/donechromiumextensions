export interface KeyEvent {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
}

const NAMED: Record<string, [key: string, code: string, vk: number, text?: string]> = {
  enter: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40], arrowleft: ['ArrowLeft', 'ArrowLeft', 37],
  arrowright: ['ArrowRight', 'ArrowRight', 39], up: ['ArrowUp', 'ArrowUp', 38], down: ['ArrowDown', 'ArrowDown', 40],
  left: ['ArrowLeft', 'ArrowLeft', 37], right: ['ArrowRight', 'ArrowRight', 39], home: ['Home', 'Home', 36], end: ['End', 'End', 35],
  pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34], insert: ['Insert', 'Insert', 45],
};
const MODIFIER: Record<string, number> = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
const SYMBOLS: Record<string, [code: string, vk: number]> = {
  '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220],
  ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192],
};
/** On macOS the system turns shortcuts into editing commands, so synthetic keys must name the command. */
const MAC_COMMANDS: Record<string, string> = {
  '4+a': 'selectAll', '4+c': 'copy', '4+x': 'cut', '4+v': 'paste', '4+z': 'undo', '12+z': 'redo',
  '4+arrowleft': 'moveToLeftEndOfLine', '4+arrowright': 'moveToRightEndOfLine', '4+arrowup': 'moveToBeginningOfDocument',
  '4+arrowdown': 'moveToEndOfDocument', '1+backspace': 'deleteWordBackward', '4+backspace': 'deleteToBeginningOfLine',
  '1+arrowleft': 'moveWordLeft', '1+arrowright': 'moveWordRight',
};

const isMac = () => /mac/i.test(navigator.userAgent);

export function modifierBits(names: string[] = []): number {
  return names.reduce((bits, n) => {
    const name = n.toLowerCase();
    const bit = name === 'mod' ? (isMac() ? 4 : 2) : MODIFIER[name];
    if (!bit) throw new Error(`Unknown modifier "${n}".`);
    return bits | bit;
  }, 0);
}

export function keyOf(name: string, shift = false): KeyEvent {
  const named = NAMED[name.toLowerCase()];
  if (named) return { key: named[0], code: named[1], windowsVirtualKeyCode: named[2], text: named[3] };
  const fn = /^f([1-9]|1[0-2])$/i.exec(name);
  if (fn) return { key: `F${fn[1]}`, code: `F${fn[1]}`, windowsVirtualKeyCode: 111 + Number(fn[1]) };
  if ([...name].length !== 1) throw new Error(`Unknown key "${name}". Examples: Enter, Escape, ArrowDown, Mod+A.`);
  return charKey(shift ? name.toUpperCase() : name);
}

function charKey(ch: string): KeyEvent {
  const upper = ch.toUpperCase();
  if (/^[A-Z]$/.test(upper)) return { key: ch, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), text: ch };
  if (/^\d$/.test(ch)) return { key: ch, code: `Digit${ch}`, windowsVirtualKeyCode: ch.charCodeAt(0), text: ch };
  const [code, vk] = SYMBOLS[ch] ?? ['', 0];
  return { key: ch, code, windowsVirtualKeyCode: vk, text: ch };
}

export interface Chord extends KeyEvent {
  modifiers: number;
  commands?: string[];
}

export function parseChord(chord: string): Chord {
  const parts = chord === '+' ? ['+'] : chord.split(/\+(?!$)/).map((p) => p.trim());
  const modifiers = modifierBits(parts.slice(0, -1));
  const key = keyOf(parts.at(-1)!, Boolean(modifiers & 8));
  // With Ctrl, Alt or Cmd held, a key is a shortcut and types nothing.
  if (modifiers & 7) delete key.text;
  const command = isMac() ? MAC_COMMANDS[`${modifiers}+${key.key.toLowerCase()}`] : undefined;
  return { ...key, modifiers, commands: command ? [command] : undefined };
}
