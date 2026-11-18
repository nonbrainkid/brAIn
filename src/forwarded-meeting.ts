const meetingRequests = [
  /^(?:please +)?add +(this|that)( +(meeting|event|invite|invitation))? +to +(my +|the +)?calendar[.!?]?$/iu,
  /^добавь(те)? +(эту встречу|это событие|это) +в +(мой +)?календарь[.!?]?$/iu,
  /^(осы|мына) +кездесуді +(күнтізбеме|күнтізбеге) +қос(шы|ыңыз)?[.!?]?$/iu,
];

export const maxForwardedMeetingTextLength = 2000;

export function isForwardedMeetingRequest(text: string): boolean {
  const command = text.trim();
  return meetingRequests.some((pattern) => pattern.test(command));
}
