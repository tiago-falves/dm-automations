// The scenarios, as data. A script is a list of engine calls, played in order by run.js:
//   ['comment', text?]   Ana comments (default: the automation's keyword; 'other' = the other automation's keyword)
//   ['dm', text, 'atTimeout'?]  ['team', text]  ['faults', {...}]  ['skip', hours]  ['viral', count]  ['reconnect']  ['pause']  ['resume']
//   a call ending in 'now' is not waited on before the next one; a dm ending in 'ifWaiting' is sent only while a conversation waits.
// `needs: 'known'` = shown only when the graph has an "email already known?" branch.
const EMAIL = 'ana@example.com', C = ['comment'], E = ['dm', EMAIL], SURE = ['dm', 'Sure!'];
export const SCENARIOS = [
  'The basics',
  {name: 'Everything goes right', script: [C, E], verdict: 'Each step is one short database transaction. Instagram is only called after the step is saved.'},
  {name: 'Returning, email already known', needs: 'known', script: [C, E, C], verdict: 'The email lives on the contact, so the same graph takes the shorter path.'},
  {name: 'She replies without an email', script: [C, SURE, ['dm', 'Will do', 'ifWaiting']], verdict: 'A reply that is not an email is its own outcome, never a silent failure.'},
  {name: 'She says “sure”, then sends it', script: [C, SURE, E], verdict: 'A conversation that ended early can pick up again when the email arrives.'},
  {name: 'She never replies', script: [C, ['skip', 24]], verdict: 'The timer is a column on the run row. No process sits waiting for 24 hours.'},
  {name: 'She replies a day late', script: [C, ['skip', 24], E], verdict: 'A late reply reopens the conversation while the automation is live and unchanged.'},
  'At the same moment',
  {name: 'Reply and timeout collide', script: [C, ['dm', EMAIL, 'atTimeout']], verdict: 'One lock per person plus a step number: the reply wins, the timer does nothing.'},
  {name: 'Same comment delivered twice', script: [['faults', {duplicateWebhooks: true}], C, E], verdict: 'Every event is stored once by its platform id, so a repeat changes nothing.'},
  {name: 'She comments twice', script: [C, C, E], verdict: 'The database refuses a second open conversation for the same person and automation.'},
  {name: 'She answers too early', script: [['comment', null, 'now'], E], verdict: 'A reply that arrives while the question is still being sent waits in the inbox and is used as soon as the graph asks for it.'},
  {name: 'Old message in the thread', script: [['dm', 'hello??'], C, E], verdict: 'Only messages that came after the question can answer it.'},
  {name: 'Two automations, one person', script: [C, ['comment', 'other'], E, ['skip', 0.1]], verdict: 'A person is asked one question at a time, so an answer is never read by the wrong automation.'},
  'When things break',
  {name: 'Worker dies before sending', script: [['faults', {crashBeforeSend: true}], C, ['faults', {crashBeforeSend: false}], ['skip', 1 / 60], E], verdict: 'The send was recorded first, so the system knows it is owed and checks before resending.'},
  {name: 'Worker dies after sending', script: [['faults', {timeoutAfterSend: true}], C, ['faults', {timeoutAfterSend: false}], ['skip', 1 / 60], E], verdict: 'Instagram does not remove duplicates for us. Reading the conversation first is what prevents a double message.'},
  {name: 'Cannot tell if it was sent', script: [['faults', {timeoutAfterSend: true, readFails: true}], C, ['faults', {timeoutAfterSend: false}], ['skip', 1 / 60], ['faults', {readFails: false}]], verdict: 'When it cannot be known, the system says so. A possible gap is better than a certain duplicate.'},
  {name: 'Instagram says slow down', script: [['faults', {rateLimited: true}], C, ['faults', {rateLimited: false}], ['skip', 1 / 60], E], verdict: 'Sends wait and are retried. Nothing is dropped, and the conversation never moves backwards.'},
  {name: 'Account login expires', script: [['faults', {tokenExpired: true}], C, ['reconnect'], E], verdict: 'A broken account is paused on its own. Nothing is dropped, and it carries on once reconnected.'},
  {name: 'Comment webhook lost', script: [['faults', {loseWebhooks: true}], C, ['faults', {loseWebhooks: false}], ['skip', 10 / 60], E], verdict: 'Webhooks are not trusted to arrive. A catch-up job finds what they missed.'},
  {name: 'Reply webhook lost', script: [C, ['faults', {loseWebhooks: true}], ['dm', EMAIL, 'atTimeout'], ['faults', {loseWebhooks: false}]], verdict: 'Before declaring “no reply”, the conversation is read once.'},
  'The owner steps in',
  {name: 'Pauses, then resumes', script: [C, ['pause'], E, ['resume']], verdict: 'Pause freezes conversations without losing what arrives meanwhile.'},
  {name: 'Team replies by hand', script: [C, ['team', 'Hi Ana, I’ll send it over myself.']], verdict: 'When a human takes over, the automation steps aside.'},
  'Scale',
  {name: 'The post goes viral', script: [['viral', 500], C, E], verdict: 'Under a spike messages are delayed in a fair order, never dropped, and other accounts are unaffected.'},
];
