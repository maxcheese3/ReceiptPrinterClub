/**
 * star-memory-switch.js — sets one memory switch on a networked Star printer.
 *
 * Setup tool, not used by the client. Star's own Printer Utility is the usual
 * way to change memory switches; this is for when it can't connect. See
 * docs/printer-setup.md for which switch to set and why.
 *
 *   node scripts/star-memory-switch.js <printer-ip> <switch> <value>
 *   node scripts/star-memory-switch.js 192.168.1.50 4 0010
 *
 *   <switch>  memory switch number, one hex digit (0-F)
 *   <value>   the switch's new value, 4 hex digits; this replaces all 16 bits,
 *             so read the current value off a self-test first and change only
 *             the bits you mean to
 *
 * Sends two commands to port 9100 (Star "Set memory switch", ESC GS #):
 *   ESC GS # , N hhhh LF NUL   define switch N = hhhh
 *   ESC GS # T 0 0000 LF NUL   save, reset and print a self-test
 *
 * The printer saves the value, resets and prints a self-test, which shows the
 * new value. Switch the printer off and on afterwards: until it has been power
 * cycled, it may print commands as text. Settings that only exist in one
 * emulation must be sent while the printer is in that emulation. Each write
 * wears the printer's settings memory, so don't run this in a loop.
 */
const net = require("net");

const [host, sw, value] = process.argv.slice(2);
if (!host || !/^[0-9a-f]$/i.test(sw || "") || !/^[0-9a-f]{4}$/i.test(value || "")) {
  console.error("Usage: node scripts/star-memory-switch.js <printer-ip> <switch 0-F> <value, 4 hex digits>");
  process.exit(2);
}

const command = (mode, n, data) => Buffer.concat([
  Buffer.from([0x1b, 0x1d, 0x23]),
  Buffer.from(mode + n + data, "ascii"),
  Buffer.from([0x0a, 0x00]),
]);
const job = Buffer.concat([
  command(",", sw.toUpperCase(), value.toUpperCase()),
  command("T", "0", "0000"),
]);

const socket = net.connect({ host, port: 9100, timeout: 10000 }, () => {
  socket.setTimeout(0);   // the timeout only guards connecting
  socket.end(job);
});
socket.on("timeout", () => { console.error(`No answer from ${host}:9100. Is the printer on and finished starting up?`); socket.destroy(); process.exit(1); });
socket.on("error", (err) => { console.error(`Couldn't reach ${host}:9100: ${err.message}`); process.exit(1); });
socket.on("close", (hadError) => {
  if (hadError) return;
  console.log(`Sent: memory switch ${sw.toUpperCase()} = ${value.toUpperCase()}.`);
  console.log("The printer should reset and print a self-test. Check the value there, then switch the printer off and on.");
});
