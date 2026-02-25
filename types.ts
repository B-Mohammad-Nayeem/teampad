
export interface TranscriptEntry {
  id: string;
  text: string;
  timestamp: Date;
  speaker: 'user' | 'model';
}

export interface ActionItem {
  task: string;
  owner: string;
  deadline: string;
}

export interface MeetingAnalysis {
  actionItems: ActionItem[];
  emailDraft: string;
  summary: string;
}

export enum ConnectionStatus {
  IDLE = 'IDLE',
  CONNECTING = 'CONNECTING',
  CONNECTED = 'CONNECTED',
  ERROR = 'ERROR'
}
