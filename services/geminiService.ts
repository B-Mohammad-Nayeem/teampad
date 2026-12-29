import type { MeetingAnalysis } from '../types';

let accessToken = '';
export function requestMeetingAccess() {
  if (!accessToken) accessToken = window.prompt('Enter your TeamPad access token')?.trim() || '';
  if (!accessToken) throw new Error('TeamPad access token required.');
}
async function meetingRequest(body: object) {
  requestMeetingAccess();
  const response = await fetch('/api/meeting', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
    body: JSON.stringify(body), cache: 'no-store'
  });
  if (response.status === 401) accessToken = '';
  if (!response.ok) throw new Error('Meeting API request failed (' + response.status + ').');
  return response.json();
}
export async function getLiveToken(): Promise<string> {
  const result = await meetingRequest({ action: 'live-token' });
  if (typeof result.token !== 'string' || !result.token) throw new Error('Invalid live token.');
  return result.token;
}
export async function analyzeMeeting(transcript: string): Promise<MeetingAnalysis> {
  if (!transcript.trim()) throw new Error('No transcript available.');
  return meetingRequest({ action: 'analyze', transcript });
}
