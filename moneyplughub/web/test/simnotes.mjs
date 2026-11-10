// Simulated players in the pacing tests write a fresh, valid note whenever they pick a note-proven task,
// the way a real player would (progression.json#noteProof).
const SENTENCE = "Today I reviewed my budget, moved spare cash toward savings, skipped takeout, checked bills, and planned groceries for the week ahead";
let n = 0;
export function simNote(minWords) {
  n += 1;
  // A unique entry number makes every note different; more numbers pad long notes (they count as
  // words but not toward the variety check).
  const parts = [SENTENCE, `entry ${n}`];
  for (let i = 0; parts.join(" ").split(/\s+/).length < minWords + 2; i++) parts.push(String(n * 1000 + i));
  return parts.join(" ");
}
export function withNotes(game) {
  const complete = game.completeTask.bind(game);
  game.completeTask = (taskId, input = {}) => complete(taskId, game.noteRule?.(taskId) && input.note === undefined ? { note: simNote(game.noteRule(taskId).minWords) } : input);
  return game;
}
