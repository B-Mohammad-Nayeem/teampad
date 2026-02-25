
import { GoogleGenAI, Type } from "@google/genai";
import { MeetingAnalysis } from "../types";

export async function analyzeMeeting(transcript: string): Promise<MeetingAnalysis> {
  const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
  
  const response = await ai.models.generateContent({
    model: "gemini-3-flash-preview", 
    contents: `You are an expert executive assistant. Analyze the meeting transcript provided below.
    
    TASKS:
    1. SUMMARY: Provide a concise 3-sentence summary of the meeting.
    2. ACTION ITEMS: Identify every single specific task, who is responsible (OWNER), and the DEADLINE mentioned. If no owner is mentioned, put "Unassigned". If no deadline is mentioned, put "Not specified".
    3. EMAIL DRAFT: Write a professional follow-up email that includes the summary and the action items in a clear, formatted list.

    TRANSCRIPT:
    """
    ${transcript}
    """`,
    config: {
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          actionItems: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                task: { type: Type.STRING, description: "Detailed description of the task" },
                owner: { type: Type.STRING, description: "Name of the person responsible" },
                deadline: { type: Type.STRING, description: "Date or timeframe mentioned" }
              },
              required: ["task", "owner", "deadline"]
            }
          },
          summary: { type: Type.STRING, description: "A high-level overview of the discussion" },
          emailDraft: { type: Type.STRING, description: "A complete, ready-to-send professional email" }
        },
        required: ["actionItems", "summary", "emailDraft"]
      }
    }
  });

  const text = response.text || '{}';
  try {
    const result = JSON.parse(text);
    return result as MeetingAnalysis;
  } catch (e) {
    console.error("JSON Parsing failed", text);
    throw new Error("Failed to parse meeting analysis. The transcript might be too short or unclear.");
  }
}
