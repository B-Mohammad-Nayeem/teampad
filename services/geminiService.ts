import type { MeetingAnalysis } from '../types';

let accessToken = '';
let googleSession = false;
export function setGoogleSession(active: boolean) { googleSession = active; if(active) accessToken = ''; }
export async function authRequest(action: string, credential?: string) { const response = await fetch('/api/meeting', {method:'POST', headers:{'Content-Type':'application/json'}, credentials:'same-origin', cache:'no-store', body:JSON.stringify({action,credential})}); if(!response.ok) throw new Error('Authentication request failed ('+response.status+').'); return response.json(); }
export function requestMeetingAccess() {
  if (googleSession) return;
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
  if (response.status === 401) { accessToken = ''; googleSession = false; }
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
