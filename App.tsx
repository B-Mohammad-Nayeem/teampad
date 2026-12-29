
import React, { useState, useCallback, useRef, useEffect } from 'react';
import { GoogleGenAI, Modality, LiveServerMessage } from '@google/genai';
import { 
  TranscriptEntry, 
  MeetingAnalysis, 
  ConnectionStatus 
} from './types';
import { analyzeMeeting, getLiveToken, requestMeetingAccess, authRequest, setGoogleSession } from './services/geminiService';
import { encode } from './utils/audio-helpers';

type AppStep = 'landing' | 'meeting' | 'review' | 'results';


function correctParticipantNames(text: string, roster: string): string {
  const names = [...new Set(roster.split(/[,;\n]/).map(n=>n.trim()).filter(n=>/^[\p{L}][\p{L}'’-]{2,}$/u.test(n)))];
  const norm=(v:string)=>v.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase();
  const phon=(v:string)=>norm(v).replace(/ph/g,'f').replace(/ee|ea|ai|ay|ey|ie|ii/g,'i').replace(/ou|oo/g,'u').replace(/[^a-z]/g,'').replace(/[aeiouy]/g,'').replace(/(.)\1+/g,'$1');
  const distance=(a:string,b:string)=>{let row=Array.from({length:b.length+1},(_,i)=>i);for(let i=1;i<=a.length;i++){const next=[i];for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(a[i-1]===b[j-1]?0:1));row=next;}return row[b.length];};
  return text.replace(/\b([A-Z][a-z]{2,})(?=\s+(?:will|shall|agreed to|is responsible for|has agreed to|needs to)\b)/g,(word)=>{
    if(names.some(n=>norm(n)===norm(word)))return word;
    const key=phon(word);if(key.length<2)return word;
    const candidates=names.filter(n=>{const p=phon(n);return p.length>=2 && (p===key || (Math.min(p.length,key.length)>=2 && distance(p,key)<=1 && distance(norm(n),norm(word))<=2));});
    return candidates.length===1?candidates[0]:word;
  });
}

const App: React.FC = () => {
  const [step, setStep] = useState<AppStep>('landing');
  const [showSetup, setShowSetup] = useState(false);
  const [account,setAccount]=useState<{name:string;email:string}|null>(null);
  const [authConfig,setAuthConfig]=useState<{clientId:string;nonce:string}|null>(null);
  const [authError,setAuthError]=useState('');
  const [authLoading,setAuthLoading]=useState(true);
  const googleButton=useRef<HTMLDivElement>(null);
  const refreshAuth=async()=>{try {const data=await authRequest('auth-status');setAccount(data.user||null);setGoogleSession(!!data.user);setAuthConfig(data.clientId?{clientId:data.clientId,nonce:data.nonce}:null);setAuthError('');}catch{setAuthError('Google sign-in unavailable. Retry or use your access token.');}finally{setAuthLoading(false);}};
  useEffect(()=>{void refreshAuth();},[]);
  useEffect(()=>{
    if(account || !authConfig || step!=='landing') return;
    let cancelled=false;
    const render=()=>{if(cancelled || !googleButton.current)return; const gis=(window as any).google?.accounts?.id;if(!gis){setAuthError('Google sign-in could not load.');return;} gis.initialize({client_id:authConfig.clientId,nonce:authConfig.nonce,callback:async(response:any)=>{try{const data=await authRequest('auth-login',response.credential);setGoogleSession(true);setAccount(data.user);setAuthError('');}catch{await refreshAuth();setAuthError('Google sign-in failed. Please try again.');}}});googleButton.current.replaceChildren();gis.renderButton(googleButton.current,{theme:'outline',size:'large',text:'continue_with',shape:'pill'});};
    if((window as any).google?.accounts?.id)render();else{let script=document.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]');if(!script){script=document.createElement('script');script.src='https://accounts.google.com/gsi/client';script.async=true;document.head.appendChild(script);}script.addEventListener('load',render,{once:true});script.addEventListener('error',()=>{if(!cancelled)setAuthError('Google sign-in could not load.');},{once:true});}
    return()=>{cancelled=true;};
  },[account,authConfig,step]);
  const logout=async()=>{try{await authRequest('auth-logout');(window as any).google?.accounts?.id?.disableAutoSelect();setGoogleSession(false);setAccount(null);setShowSetup(false);await refreshAuth();}catch{setAuthError('Logout failed. Please retry.');}};

  const [status, setStatus] = useState<ConnectionStatus>(ConnectionStatus.IDLE);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [analysis, setAnalysis] = useState<MeetingAnalysis | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [editedEmail, setEditedEmail] = useState('');
  const [roster, setRoster] = useState('');
  const [reviewText, setReviewText] = useState('');
  
  // Setup State
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedMic, setSelectedMic] = useState<string>('');
  const [isSystemAudioEnabled, setIsSystemAudioEnabled] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);

  const sessionRef = useRef<any>(null);
  const stoppingRef = useRef(false);
  const lastTranscriptAt = useRef(0);
  const [isStopping, setIsStopping] = useState(false);
  const timerRef = useRef<number | null>(null);
  const fullTranscriptRef = useRef<string>('');
  const audioContextRef = useRef<AudioContext | null>(null);
  const streamsRef = useRef<MediaStream[]>([]);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animationFrameRef = useRef<number | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);

  // Auto-scroll transcript
  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [transcript]);

  const startVisualizer = async (deviceId: string) => {
    try {
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
      const constraints = deviceId ? { audio: { deviceId: { exact: deviceId } } } : { audio: true };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
      const analyser = audioContext.createAnalyser();
      const source = audioContext.createMediaStreamSource(stream);
      source.connect(analyser);
      analyser.fftSize = 256;
      const bufferLength = analyser.frequencyBinCount;
      const dataArray = new Uint8Array(bufferLength);
      
      const draw = () => {
        if (!canvasRef.current) return;
        const ctx = canvasRef.current.getContext('2d');
        if (!ctx) return;
        analyser.getByteFrequencyData(dataArray);
        ctx.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
        
        const barWidth = (canvasRef.current.width / bufferLength) * 2.5;
        let x = 0;
        for (let i = 0; i < bufferLength; i++) {
          const barHeight = dataArray[i] / 2.5;
          ctx.fillStyle = `rgb(99, 102, 241)`;
          ctx.fillRect(x, canvasRef.current.height - barHeight, barWidth, barHeight);
          x += barWidth + 1;
        }
        const sum = dataArray.reduce((a, b) => a + b, 0);
        setAudioLevel(sum / bufferLength);
        animationFrameRef.current = requestAnimationFrame(draw);
      };
      draw();
      return () => {
        stream.getTracks().forEach(t => t.stop());
        audioContext.close();
      };
    } catch (err) { console.error("Visualizer failed", err); }
  };

  useEffect(() => {
    if (showSetup) refreshDevices();
    else if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
  }, [showSetup]);

  useEffect(() => {
    if (selectedMic && showSetup) startVisualizer(selectedMic);
  }, [selectedMic, showSetup]);

  const refreshDevices = async () => {
    try {
      const permissionStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      permissionStream.getTracks().forEach(t => t.stop());
      const allDevices = await navigator.mediaDevices.enumerateDevices();
      const audioIn = allDevices.filter(d => d.kind === 'audioinput');
      setDevices(audioIn);
      if (audioIn.length > 0 && !selectedMic) setSelectedMic(audioIn[0].deviceId);
    } catch (err) { console.error("Device error", err); }
  };

  useEffect(() => {
    if (status === ConnectionStatus.CONNECTED) {
      timerRef.current = window.setInterval(() => setElapsedTime(prev => prev + 1), 1000);
    } else if (timerRef.current) clearInterval(timerRef.current);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [status]);

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const releaseMeetingAudio = () => {
    streamsRef.current.forEach(stream => stream.getTracks().forEach(track => track.stop()));
    streamsRef.current = [];
    const context = audioContextRef.current;
    audioContextRef.current = null;
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  };

  const startMeeting = async () => {
    try {
      setShowSetup(false);
      setTranscript([]);
      fullTranscriptRef.current = '';
      stoppingRef.current = false;
      lastTranscriptAt.current = 0;
      setIsStopping(false);
      setAnalysis(null);
      setElapsedTime(0);
      setStep('meeting');
      setStatus(ConnectionStatus.CONNECTING);

      requestMeetingAccess();
      const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      audioContextRef.current = audioContext;
      await audioContext.resume();
      const mixedDest = audioContext.createMediaStreamDestination();
      const micGain = audioContext.createGain();
      micGain.connect(mixedDest);

      const micStream = await navigator.mediaDevices.getUserMedia({ 
        audio: { 
          deviceId: selectedMic ? { exact: selectedMic } : undefined,
          echoCancellation: true,
          noiseSuppression: !isSystemAudioEnabled,
          autoGainControl: !isSystemAudioEnabled
        } 
      });
      streamsRef.current.push(micStream);
      const micSource = audioContext.createMediaStreamSource(micStream);
      micSource.connect(micGain);

      if (isSystemAudioEnabled) {
        try {
          const systemStream = await navigator.mediaDevices.getDisplayMedia({ 
            video: true, 
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } 
          } as any);
          
          if (systemStream.getAudioTracks().length > 0) {
            streamsRef.current.push(systemStream);
            const systemSource = audioContext.createMediaStreamSource(systemStream);
            const systemGain = audioContext.createGain();
            micGain.gain.value = 0.5;
            systemGain.gain.value = 0.5;
            systemSource.connect(systemGain);
            systemGain.connect(mixedDest);
          } else {
            systemStream.getTracks().forEach(t => t.stop());
            alert("Warning: No tab audio detected. Make sure you checked 'Also share tab audio' in the share dialog.");
          }
        } catch (e) {
          console.warn("Direct participant capture cancelled or failed.");
        }
      }

      const pendingAudio: string[] = [];
      let liveSession: any = null;
      const processor = audioContext.createScriptProcessor(4096, 1, 1);
      const mixedSource = audioContext.createMediaStreamSource(mixedDest.stream);
      const silent = audioContext.createGain(); silent.gain.value = 0;
      mixedSource.connect(processor); processor.connect(silent); silent.connect(audioContext.destination);
      processor.onaudioprocess = (e) => {
        if (stoppingRef.current) return;
        const input = e.inputBuffer.getChannelData(0);
        const ratio = audioContext.sampleRate / 16000;
        const pcm = new Int16Array(Math.floor(input.length / ratio));
        for(let i=0;i<pcm.length;i++){ const pos=i*ratio; const j=Math.floor(pos); const frac=pos-j; const v=Math.max(-1,Math.min(1,input[j]*(1-frac)+(input[Math.min(j+1,input.length-1)]||0)*frac)); pcm[i]=v<0?v*32768:v*32767; }
        const data=encode(new Uint8Array(pcm.buffer));
        if(liveSession){try{liveSession.sendRealtimeInput({media:{data,mimeType:'audio/pcm;rate=16000'}});}catch{releaseMeetingAudio();setStatus(ConnectionStatus.ERROR);}}
        else {pendingAudio.push(data);if(pendingAudio.length>Math.ceil(30*audioContext.sampleRate/4096))pendingAudio.shift();}
      };
      const token = await getLiveToken();
      const ai = new GoogleGenAI({ apiKey: token, httpOptions: { apiVersion: 'v1alpha' } });
      const sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-12-2025',
        callbacks: {
          onopen: () => {
            setStatus(ConnectionStatus.CONNECTED);

          },
          onmessage: (message: LiveServerMessage) => {
            if (message.serverContent?.inputTranscription) {
              const text = message.serverContent.inputTranscription.text;
              if (text) {
                fullTranscriptRef.current += text;
                lastTranscriptAt.current = Date.now();
                setTranscript(prev => {
                  const entry: TranscriptEntry = { 
                    id: Date.now().toString(), 
                    text: text, 
                    timestamp: new Date(), 
                    speaker: 'user' 
                  };
                  return prev.length ? [{ ...prev[0], text: fullTranscriptRef.current }] : [entry];
                });
              }
            }
          },
          onerror: (e) => {
            console.error("Gemini Live API Error:", e);
            releaseMeetingAudio();
            setStatus(ConnectionStatus.ERROR);
            if (e.toString().includes("demand")) {
              alert("Gemini is currently under high demand. Please try again in a few minutes.");
            }
          },
          onclose: () => { releaseMeetingAudio(); setStatus(ConnectionStatus.IDLE); }
        },
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          systemInstruction: "You are an invisible scribe. Transcribe incoming meeting audio faithfully, including all speakers, Indian English and other English accents, multilingual speech and proper names. Preserve spoken names rather than substituting similar English words. Never invent missing names. Do not provide spoken responses." + (roster.trim() ? " Participant spelling reference only (match acoustically, never infer assignments): " + roster.trim() : "")
        }
      });

      sessionRef.current = await sessionPromise;
      liveSession = sessionRef.current;
      for(const data of pendingAudio) liveSession.sendRealtimeInput({media:{data,mimeType:'audio/pcm;rate=16000'}});
      pendingAudio.length=0;
    } catch (err) {
      releaseMeetingAudio();
      console.error("Failed to start meeting:", err);
      setStatus(ConnectionStatus.ERROR);
      setStep('landing');
      alert("Error starting meeting: " + (err as Error).message);
    }
  };

  const endMeeting = async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    setIsStopping(true);
    setStatus(ConnectionStatus.IDLE);
    releaseMeetingAudio();
    const session = sessionRef.current;
    if (session) {
      try {
        session.sendRealtimeInput({ audioStreamEnd: true });
        const started = Date.now();
        while (Date.now() - started < 12000) {
          await new Promise(resolve => setTimeout(resolve, 200));
          if (Date.now() - started >= 5000 && Date.now() - lastTranscriptAt.current >= 3500) break;
        }
      } catch { /* preserve received transcript */ }
    }
    try { session?.close(); } catch { /* already disconnected */ }
    sessionRef.current = null;
    releaseMeetingAudio();
    setReviewText(correctParticipantNames(fullTranscriptRef.current.trim(), roster));
    setStep('review');
    setIsStopping(false);
  };

  const generateReviewedSummary = async () => {
    setStep('results');
    setIsAnalyzing(true);
    
    try {
      const text = correctParticipantNames(reviewText.trim(), roster);
      if (!text || text.length < 10) {
        throw new Error("The transcription is too short to analyze. Make sure audio was being captured correctly.");
      }
      const result = await analyzeMeeting(roster.trim() ? 'Participant name reference (not evidence of assignments): ' + roster.trim() + '\n\nMeeting transcript:\n' + text : text);
      setAnalysis(result);
      setEditedEmail(result.emailDraft);
    } catch (err: any) { 
      alert(err.message || "Analysis failed."); 
      setStep('review'); 
    } finally { 
      setIsAnalyzing(false); 
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#F9FAFB] selection:bg-indigo-600 selection:text-white antialiased font-sans overflow-x-hidden">
      {/* Premium Header */}
      <nav className="px-8 py-6 md:px-12 md:py-8 flex items-center justify-between border-b border-slate-200/60 bg-white/70 backdrop-blur-2xl sticky top-0 z-[60]">
        <div className="flex items-center gap-4 cursor-pointer group" onClick={() => setStep('landing')}>
          <div className="w-12 h-12 bg-slate-900 rounded-2xl flex items-center justify-center shadow-lg group-hover:bg-indigo-600 transition-all duration-300 group-hover:scale-105">
            <svg className="w-6 h-6 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M13 10V3L4 14h7v7l9-11h-7z" />
            </svg>
          </div>
          <span className="text-2xl font-black text-slate-900 tracking-tight">TeamPad<span className="text-indigo-600">AI</span></span>
        </div>
        
        {step !== 'landing' && (
          <div className="flex items-center gap-6">
             <div className="hidden md:flex flex-col items-end">
                <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest leading-none">Session Status</span>
                <span className={`text-xs font-bold uppercase ${status === ConnectionStatus.CONNECTED ? 'text-green-600' : 'text-slate-400'}`}>{status}</span>
             </div>
             <div className={`px-5 py-2 rounded-full flex items-center gap-3 border-2 transition-all ${
               status === ConnectionStatus.CONNECTED ? 'bg-green-50 border-green-100' : 'bg-slate-50 border-slate-100'
             }`}>
               <span className={`w-2 h-2 rounded-full ${status === ConnectionStatus.CONNECTED ? 'bg-green-500 animate-pulse' : 'bg-slate-300'}`}></span>
             </div>
          </div>
        )}
      </nav>

      <main className="flex-1 flex flex-col relative overflow-x-hidden">
        {step === 'landing' && (
          <div className="flex-1 flex flex-col items-center justify-center text-center p-6 bg-gradient-to-b from-white to-indigo-50/30">
            <div className="max-w-4xl animate-in fade-in slide-in-from-bottom-6 duration-1000">
               <div className="inline-block px-4 py-2 bg-indigo-50 text-indigo-700 rounded-full text-xs font-black uppercase tracking-widest mb-8 border border-indigo-100">
                  Powered by STN Team
               </div>
              <h1 className="text-6xl md:text-8xl font-black text-slate-900 tracking-tighter mb-8 leading-tight">
                Turn Conversations <br/>into <span className="text-transparent bg-clip-text bg-gradient-to-r from-indigo-600 to-violet-600">Action</span>.
              </h1>
              <p className="text-lg md:text-xl text-slate-500 mb-12 leading-relaxed max-w-2xl mx-auto font-medium">
                High-fidelity transcription for every participant. Professional follow-ups drafted instantly.
              </p>
              {account ? <div className="mb-5 text-sm text-slate-600">Signed in as {account.email} <button className="ml-3 underline" onClick={logout}>Sign out</button></div> : <div className="mb-5 flex flex-col items-center gap-3">{authLoading ? <span>Checking sign-in…</span> : <div ref={googleButton}/>}<button className="text-sm underline text-slate-500" onClick={()=>setShowSetup(true)}>Use access token instead</button></div>}
              {authError && <p role="alert" className="mb-4 text-red-600">{authError} <button className="underline" onClick={refreshAuth}>Retry</button></p>}
              <button 
                disabled={!account}
                onClick={() => setShowSetup(true)}
                className="group px-12 py-7 bg-indigo-600 text-white rounded-[2rem] font-black text-xl hover:bg-indigo-700 transition-all shadow-2xl hover:shadow-indigo-200 hover:-translate-y-1 flex items-center gap-4 active:scale-95"
              >
                Launch Studio
                <svg className="w-6 h-6 transition-transform group-hover:translate-x-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M14 5l7 7m0 0l-7 7m7-7H3" />
                </svg>
              </button>
            </div>
          </div>
        )}
        
        {step === 'meeting' && (
          <div className="flex-1 flex flex-col max-w-6xl mx-auto w-full p-6 md:p-12 animate-in fade-in duration-500">
            <div className="bg-white rounded-[3.5rem] border border-slate-200 shadow-2xl shadow-slate-200/50 overflow-hidden flex flex-col h-[75vh]">
              {/* Header inside transcript card */}
              <div className="px-12 py-8 border-b border-slate-50 flex items-center justify-between bg-slate-50/30 backdrop-blur-md">
                <div className="flex items-center gap-6">
                  <div className="relative flex items-center justify-center">
                    <div className="w-10 h-10 bg-indigo-500/20 rounded-full animate-ping absolute"></div>
                    <div className="w-4 h-4 bg-indigo-600 rounded-full relative shadow-sm border-2 border-white"></div>
                  </div>
                  <div>
                    <h2 className="text-xl font-black text-slate-900 tracking-tight">Active Scribe</h2>
                    <p className="text-[10px] font-bold text-indigo-500 uppercase tracking-widest mt-0.5">Capturing all voices</p>
                  </div>
                </div>
                <div className="text-3xl font-mono font-black text-slate-900 bg-white px-8 py-4 rounded-2xl border border-slate-200 shadow-sm">
                  {formatTime(elapsedTime)}
                </div>
              </div>
              
              {/* Transcript Display */}
              <div className="flex-1 p-12 md:p-20 overflow-y-auto space-y-8 scroll-smooth custom-scrollbar">
                {transcript.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center space-y-6">
                    <div className="w-32 h-32 bg-slate-50 rounded-[2.5rem] flex items-center justify-center border border-slate-100">
                      <svg className="w-12 h-12 text-slate-200 animate-pulse" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                      </svg>
                    </div>
                    <p className="text-xl font-bold text-slate-300">Listening to conversation...</p>
                  </div>
                ) : (
                  transcript.map((t, idx) => (
                    <div key={idx} className="animate-in slide-in-from-left-4 duration-500">
                      <p className="text-3xl leading-snug tracking-tight text-slate-800 font-bold opacity-90 transition-opacity">
                        {t.text}
                      </p>
                    </div>
                  ))
                )}
                <div ref={transcriptEndRef} />
              </div>

              {/* Stop Button */}
              <div className="p-10 border-t border-slate-50 bg-white/80 backdrop-blur-sm">
                <button 
                  onClick={endMeeting}
                  disabled={isStopping || status === ConnectionStatus.CONNECTING}
                  className="w-full py-8 bg-slate-900 text-white rounded-[2rem] font-black text-2xl hover:bg-red-600 transition-all shadow-xl hover:-translate-y-1 flex items-center justify-center gap-4 active:scale-95"
                >
                  <svg className="w-6 h-6" fill="currentColor" viewBox="0 0 20 20">
                    <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8 7a1 1 0 00-1 1v4a1 1 0 001 1h4a1 1 0 001-1V8a1 1 0 00-1-1H8z" clipRule="evenodd" />
                  </svg>
                  {isStopping ? 'Finalizing transcript…' : 'Stop & Review Transcript'}
                </button>
              </div>
            </div>
          </div>
        )}
        
        {step === 'review' && (
          <section className="w-full max-w-4xl mx-auto p-8 space-y-6">
            <h2 className="text-3xl font-black">Review transcript</h2>
            <p className="text-slate-500">Check names carefully, especially unfamiliar or similar-sounding names. Correct uncertain names, dates and missing details before generating the summary.</p>
            <label className="block font-bold">Participant names (optional)</label>
            <input className="w-full border rounded-xl p-4" value={roster} onChange={e => setRoster(e.target.value)} placeholder="Participant names, e.g. Nayeem, Rahul, Priya" maxLength={2000} />
            <label className="block font-bold">Meeting transcript</label>
            <textarea className="w-full border rounded-xl p-4 min-h-[300px]" value={reviewText} onChange={e => setReviewText(e.target.value)} />
            <button disabled={reviewText.trim().length < 10} onClick={generateReviewedSummary} className="w-full bg-indigo-600 text-white rounded-xl p-5 font-bold disabled:opacity-50">Generate Summary</button>
          </section>
        )}
        {step === 'results' && <ResultsView analysis={analysis} isAnalyzing={isAnalyzing} editedEmail={editedEmail} setEditedEmail={setEditedEmail} setStep={setStep} />}
      </main>

      {/* SETUP STUDIO MODAL */}
      {showSetup && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 md:p-10 animate-in fade-in duration-300">
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-xl" onClick={() => setShowSetup(false)}></div>
          
          <div className="relative bg-white w-full max-w-4xl rounded-[3rem] shadow-3xl overflow-hidden flex flex-col md:flex-row animate-in zoom-in-95 duration-500" onClick={(e) => e.stopPropagation()}>
            <div className="flex-1 p-10 md:p-14 space-y-10">
              <div>
                <h2 className="text-3xl font-black text-slate-900 tracking-tight">Setup Studio</h2>
                <p className="text-slate-500 font-bold mt-1 text-sm">Calibrate your signal for high-fidelity capture.</p>
              </div>

              <div className="space-y-8">
                <div className="bg-slate-50 rounded-3xl p-8 border border-slate-100 relative overflow-hidden h-40 flex items-end">
                  <canvas ref={canvasRef} width={400} height={100} className="w-full h-full opacity-60" />
                  <div className="absolute top-6 left-6 flex items-center gap-2">
                    <div className={`w-2 h-2 rounded-full ${audioLevel > 5 ? 'bg-indigo-500' : 'bg-slate-300'}`}></div>
                    <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Mixed Signal</span>
                  </div>
                </div>

                <div className="space-y-3">
                  <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-2">Preferred Microphone</label>
                  <select 
                    className="w-full p-5 bg-slate-50 border border-slate-200 rounded-2xl outline-none focus:border-indigo-500 font-bold text-slate-700 shadow-sm appearance-none"
                    value={selectedMic}
                    onChange={(e) => setSelectedMic(e.target.value)}
                  >
                    {devices.map(d => (
                      <option key={d.deviceId} value={d.deviceId}>{d.label || 'Default Microphone'}</option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            <div className="flex-1 bg-slate-50 p-10 md:p-14 flex flex-col justify-between border-l border-slate-200/50">
              <div className="space-y-8">
                <div className="space-y-4">
                  <h4 className="text-lg font-black text-slate-900 tracking-tight">Participant Audio</h4>
                  <label className="block text-xs font-bold">Participant names (optional)</label>
                  <input className="w-full border rounded-xl p-3" value={roster} onChange={e => setRoster(e.target.value)} placeholder="Participant names, e.g. Nayeem, Rahul, Priya" maxLength={2000} />
                  <p className="text-slate-500 font-medium text-xs leading-relaxed">
                    Capture incoming voices from Zoom, Teams, or Google Meet tabs.
                  </p>
                  
                  <button 
                    onClick={(e) => { e.preventDefault(); setIsSystemAudioEnabled(!isSystemAudioEnabled); }}
                    className={`w-full p-6 rounded-2xl border-2 transition-all flex items-center justify-between group active:scale-[0.98] ${
                      isSystemAudioEnabled ? 'bg-indigo-600 border-indigo-600 text-white shadow-lg' : 'bg-white border-slate-200 text-slate-600 hover:border-indigo-300'
                    }`}
                  >
                    <div className="flex items-center gap-4">
                      <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${isSystemAudioEnabled ? 'bg-white/20' : 'bg-slate-100'}`}>
                        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>
                      </div>
                      <div className="text-left">
                        <p className="font-black text-sm uppercase tracking-wider leading-none mb-1">Tab Audio Scribe</p>
                        <p className="text-[10px] font-bold opacity-70">Capture other speakers</p>
                      </div>
                    </div>
                    <div className={`w-5 h-5 rounded-full border-4 ${isSystemAudioEnabled ? 'bg-white border-indigo-400' : 'bg-transparent border-slate-200'}`}></div>
                  </button>
                </div>

                <div className="p-5 bg-amber-50 rounded-2xl border border-amber-100">
                  <p className="text-[10px] font-black text-amber-700 uppercase tracking-widest mb-1.5 flex items-center gap-2">
                    <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" /></svg>
                    Required Steps
                  </p>
                  <p className="text-[11px] font-bold text-amber-800 leading-relaxed">
                    When prompted, select the <b>Meeting Tab</b> and ensure <b>"Also share tab audio"</b> is checked.
                  </p>
                </div>
              </div>

              <div className="flex gap-4 mt-10">
                <button onClick={() => setShowSetup(false)} className="px-8 py-5 bg-white border border-slate-200 text-slate-500 rounded-2xl font-black text-sm hover:bg-slate-50 transition-all">Cancel</button>
                <button onClick={startMeeting} className="flex-1 py-5 bg-indigo-600 text-white rounded-2xl font-black text-md hover:bg-indigo-700 transition-all shadow-xl active:scale-95">Go Live</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// --- ENHANCED RESULTS VIEW ---
const ResultsView = ({ analysis, isAnalyzing, editedEmail, setEditedEmail, setStep }: any) => {
  const [copied, setCopied] = useState(false);
  const [showMailOptions, setShowMailOptions] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(editedEmail);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const openMailClient = () => {
    const subject = encodeURIComponent("Meeting Follow-up & Action Items Roadmap");
    const body = encodeURIComponent(editedEmail);
    window.location.href = `mailto:?subject=${subject}&body=${body}`;
  };

  const openGmail = () => {
    const subject = encodeURIComponent("Meeting Follow-up & Action Items Roadmap");
    const body = encodeURIComponent(editedEmail);
    const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&tf=1&to=&su=${subject}&body=${body}`;
    window.open(gmailUrl, '_blank');
  };

  const downloadSummary = () => {
    const content = `MEETING SUMMARY\n\n${analysis?.summary}\n\nACTION ITEMS:\n${analysis?.actionItems.map((ai: any) => `- [ ] ${ai.task} (Owner: ${ai.owner}, Deadline: ${ai.deadline})`).join('\n')}\n\nEMAIL DRAFT:\n${editedEmail}`;
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `meeting_roadmap_${new Date().toISOString().slice(0, 10)}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (isAnalyzing) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 animate-in fade-in zoom-in-95 duration-700">
        <div className="relative w-40 h-40 mb-12">
          <div className="absolute inset-0 border-[10px] border-slate-100 rounded-[2.5rem]"></div>
          <div className="absolute inset-0 border-[10px] border-indigo-600 border-t-transparent rounded-[2.5rem] animate-spin"></div>
          <div className="absolute inset-0 flex items-center justify-center">
            <svg className="w-12 h-12 text-indigo-600 animate-pulse" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M13 10V3L4 14h7v7l9-11h-7z" />
            </svg>
          </div>
        </div>
        <h2 className="text-5xl font-black text-slate-900 mb-6 tracking-tighter text-center">Distilling Voices...</h2>
        <p className="text-xl text-slate-400 font-bold max-w-xl text-center leading-relaxed">
          Gemini 3 is synthesizing the conversation into a strategic roadmap and executive summary.
        </p>
      </div>
    );
  }

  return (
    <div className="flex-1 max-w-7xl mx-auto w-full p-6 md:p-12 animate-in fade-in slide-in-from-bottom-8 duration-1000">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-start">
        
        {/* LEFT PANEL: Snapshot & Stack */}
        <div className="lg:col-span-5 space-y-10">
          
          {/* Executive Snapshot */}
          <section className="bg-slate-900 rounded-[3rem] p-10 md:p-14 text-white shadow-2xl relative overflow-hidden group border border-white/5">
            <div className="absolute -right-20 -top-20 w-64 h-64 bg-indigo-500/20 rounded-full blur-[80px] group-hover:bg-indigo-500/30 transition-all duration-1000"></div>
            <div className="flex items-center gap-4 mb-8">
              <div className="w-10 h-10 bg-indigo-500/20 rounded-xl flex items-center justify-center border border-indigo-500/30">
                <svg className="w-5 h-5 text-indigo-300" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
              </div>
              <h3 className="text-[10px] font-black uppercase tracking-[0.4em] text-indigo-400">Executive Snapshot</h3>
            </div>
            <p className="text-2xl md:text-3xl leading-snug font-bold tracking-tight text-indigo-50 italic">
              "{analysis?.summary}"
            </p>
          </section>

          {/* Priority Stack (Tasks) */}
          <section className="space-y-6">
            <div className="flex items-center justify-between px-4">
               <div className="flex items-center gap-3">
                 <h2 className="text-2xl font-black text-slate-900 tracking-tight">Priority Stack</h2>
                 <span className="bg-indigo-50 text-indigo-600 px-3 py-1 rounded-full text-[9px] font-black border border-indigo-100 uppercase">{analysis?.actionItems.length} Tasks</span>
               </div>
               <button onClick={downloadSummary} className="text-[9px] font-black uppercase tracking-[0.2em] text-slate-400 hover:text-indigo-600 transition-colors flex items-center gap-2">
                 <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
                 Export .TXT
               </button>
            </div>

            <div className="space-y-4">
              {analysis?.actionItems.map((item: any, idx: number) => (
                <div key={idx} className="bg-white p-8 rounded-[2.5rem] border border-slate-200/60 shadow-sm hover:shadow-xl hover:-translate-y-1 hover:border-indigo-100 transition-all group flex flex-col gap-6">
                  <div className="flex items-center justify-between">
                    <div className="w-10 h-10 bg-slate-50 rounded-xl flex items-center justify-center font-black text-slate-300 border border-slate-100 group-hover:bg-indigo-50 group-hover:text-indigo-600 transition-colors text-sm">
                      {idx + 1}
                    </div>
                    <div className="bg-green-50 text-green-700 px-3 py-1 rounded-lg text-[9px] font-black uppercase border border-green-100">Live Task</div>
                  </div>
                  <p className="text-xl font-black text-slate-800 leading-tight group-hover:text-indigo-600 transition-colors">{item.task}</p>
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="bg-slate-50 text-slate-600 px-4 py-2 rounded-xl text-[10px] font-black border border-slate-100 flex items-center gap-2">
                      <div className="w-4 h-4 bg-slate-200 rounded-full text-[7px] flex items-center justify-center">👤</div>
                      {item.owner}
                    </div>
                    <div className="bg-indigo-50 text-indigo-700 px-4 py-2 rounded-xl text-[10px] font-black border border-indigo-100 flex items-center gap-2">
                      <svg className="w-3.5 h-3.5 opacity-50" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                      {item.deadline}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>

        {/* RIGHT PANEL: Smart Composer */}
        <div className="lg:col-span-7 flex flex-col space-y-6">
          <div className="flex items-center justify-between px-6">
            <h2 className="text-3xl font-black text-slate-900 tracking-tight">Smart Composer</h2>
            <button 
              onClick={() => setStep('landing')} 
              className="px-6 py-3 bg-white text-indigo-600 rounded-xl text-[10px] font-black border border-indigo-100 shadow-sm hover:bg-indigo-50 transition-all uppercase tracking-widest"
            >
              Reset Session
            </button>
          </div>
          
          <div className="bg-white rounded-[3rem] border border-slate-200/70 shadow-2xl shadow-slate-200/40 flex flex-col overflow-hidden h-full min-h-[700px]">
            {/* Fake Email Header */}
            <div className="px-10 py-8 border-b border-slate-100 bg-slate-50/40 flex flex-col gap-5">
               <div className="flex items-center gap-4">
                  <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest w-16">Subject:</span>
                  <div className="flex-1 font-bold text-slate-800 text-lg">Meeting Summary & Action Items Roadmap</div>
               </div>
               <div className="flex items-center gap-4">
                  <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest w-16">Drafted:</span>
                  <div className="flex-1 text-xs font-bold text-slate-400 italic">Auto-generated via AI Scribe</div>
               </div>
            </div>

            <textarea 
              className="flex-1 p-12 text-slate-700 leading-relaxed font-medium outline-none resize-none text-xl bg-white selection:bg-indigo-100 scroll-smooth custom-scrollbar"
              value={editedEmail}
              spellCheck={false}
              onChange={(e) => setEditedEmail(e.target.value)}
            />

            {/* Smart Actions */}
            <div className="p-10 border-t border-slate-50 bg-white/80 backdrop-blur-md">
              <div className="flex flex-col sm:flex-row gap-5 relative">
                <div className="flex-[2] relative group">
                   <button 
                    onClick={() => setShowMailOptions(!showMailOptions)} 
                    className="w-full py-6 bg-indigo-600 text-white rounded-[1.75rem] font-black text-lg hover:bg-indigo-700 transition-all shadow-xl shadow-indigo-100 flex items-center justify-center gap-4 active:scale-[0.98]"
                  >
                    <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" /></svg>
                    Deploy to Email
                    <svg className={`w-5 h-5 transition-transform ${showMailOptions ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M19 9l-7 7-7-7" /></svg>
                  </button>

                  {showMailOptions && (
                    <div className="absolute bottom-full left-0 mb-4 w-full bg-white border border-slate-200 rounded-[2rem] shadow-3xl overflow-hidden animate-in fade-in slide-in-from-bottom-2 z-50">
                      <button onClick={openMailClient} className="w-full px-8 py-5 text-left hover:bg-slate-50 border-b border-slate-50 flex items-center justify-between group/opt">
                        <div>
                          <p className="font-black text-slate-800 text-sm">Default Mail Client</p>
                          <p className="text-[9px] font-bold text-slate-400">Outlook, Apple Mail, Windows Mail</p>
                        </div>
                        <div className="w-8 h-8 rounded-lg bg-indigo-50 flex items-center justify-center group-hover/opt:bg-indigo-100 transition-colors">
                           <svg className="w-4 h-4 text-indigo-600" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" /></svg>
                        </div>
                      </button>
                      <button onClick={openGmail} className="w-full px-8 py-5 text-left hover:bg-slate-50 flex items-center justify-between group/opt">
                        <div>
                          <p className="font-black text-slate-800 text-sm">Open in Gmail</p>
                          <p className="text-[9px] font-bold text-slate-400">Direct Gmail browser composer</p>
                        </div>
                        <div className="w-8 h-8 rounded-lg bg-red-50 flex items-center justify-center group-hover/opt:bg-red-100 transition-colors">
                           <svg className="w-4 h-4 text-red-600" fill="currentColor" viewBox="0 0 24 24"><path d="M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L12 9.573l8.073-6.08c1.618-1.214 3.927-.059 3.927 1.964z"/></svg>
                        </div>
                      </button>
                    </div>
                  )}
                </div>

                <button 
                  onClick={handleCopy} 
                  className={`flex-1 py-6 rounded-[1.75rem] font-black text-lg border-2 transition-all active:scale-95 flex items-center justify-center gap-3 ${
                    copied ? 'bg-green-50 border-green-200 text-green-600' : 'bg-white border-slate-200 text-slate-600 hover:border-indigo-200'
                  }`}
                >
                  {copied ? (
                    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" /></svg>
                  ) : (
                    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2" /></svg>
                  )}
                  {copied ? 'Copied!' : 'Copy Draft'}
                </button>
              </div>
              <p className="text-center text-[9px] font-black text-slate-300 uppercase tracking-[0.3em] mt-6">Secure Executive Intelligence • Gemini 3 Flash</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default App;
