import React, { useState, useRef, useEffect } from 'react';
import { 
  Upload, 
  Send, 
  FileText, 
  MessageSquare, 
  Loader2, 
  CheckCircle2, 
  AlertCircle,
  ChevronRight,
  Trash2,
  Bot,
  User,
  Cpu,
  Download,
  LogOut
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { cn } from './lib/utils';
import { RAGService, Chunk } from './services/ragService';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { 
  collection, 
  addDoc, 
  query, 
  orderBy, 
  onSnapshot, 
  doc, 
  setDoc, 
  getDocs,
  serverTimestamp,
  getDocFromServer
} from 'firebase/firestore';
import { Auth, UserProfile, ErrorBoundary } from './components/Auth';

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
}

interface ChatSession {
  id: string;
  fileName: string;
  model: string;
  chunks?: Chunk[];
  createdAt: string;
  updatedAt: string;
}

const MODELS = [
  { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash', description: 'Fast and efficient' },
  { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro', description: 'Most capable' },
  { id: 'gemini-3.1-flash-lite-preview', name: 'Gemini 3.1 Flash Lite', description: 'Lightweight' },
];

export default function AppWrapper() {
  return (
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
}

function App() {
  const [user, setUser] = useState<any>(null);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isProcessed, setIsProcessed] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [input, setInput] = useState('');
  const [isTyping, setIsTyping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedModel, setSelectedModel] = useState(MODELS[0].id);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  
  const ragServiceRef = useRef<RAGService | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Test Firestore connection
  useEffect(() => {
    async function testConnection() {
      try {
        await getDocFromServer(doc(db, 'test', 'connection'));
      } catch (error) {
        if(error instanceof Error && error.message.includes('the client is offline')) {
          console.error("Please check your Firebase configuration. ");
        }
      }
    }
    testConnection();
  }, []);

  // Auth state listener
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setUser(user);
      setIsAuthReady(true);
      if (!user) {
        setSessions([]);
        setCurrentSessionId(null);
        setMessages([]);
        setIsProcessed(false);
      }
    });
    return () => unsubscribe();
  }, []);

  // Sync sessions from Firestore
  useEffect(() => {
    if (!user) return;

    const q = query(
      collection(db, 'users', user.uid, 'sessions')
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const sessionsData = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as ChatSession[];
      // Sort manually by updatedAt desc
      sessionsData.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
      setSessions(sessionsData);
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `users/${user.uid}/sessions`);
    });

    return () => unsubscribe();
  }, [user]);

  // Sync messages from Firestore for current session
  useEffect(() => {
    if (!user || !currentSessionId) return;

    const q = query(
      collection(db, 'users', user.uid, 'sessions', currentSessionId, 'messages')
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const messagesData = snapshot.docs.map(doc => {
        const data = doc.data();
        return {
          id: doc.id,
          role: data.role,
          content: data.content,
          timestamp: new Date(data.timestamp)
        };
      }) as Message[];
      // Sort manually by timestamp asc
      messagesData.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
      setMessages(messagesData);
    }, (err) => {
      handleFirestoreError(err, OperationType.LIST, `users/${user.uid}/sessions/${currentSessionId}/messages`);
    });

    // Also load session data (chunks) if not already loaded
    const loadSessionData = async () => {
      try {
        const sessionDoc = await getDocs(collection(db, 'users', user.uid, 'sessions'));
        const currentDoc = sessionDoc.docs.find(d => d.id === currentSessionId);
        if (currentDoc) {
          const data = currentDoc.data();
          if (data.chunks && ragServiceRef.current) {
            ragServiceRef.current.setChunks(data.chunks);
            setIsProcessed(true);
          }
        }
      } catch (err) {
        console.error("Failed to load session chunks:", err);
      }
    };
    
    if (!isProcessed) {
      loadSessionData();
    }

    return () => unsubscribe();
  }, [user, currentSessionId]);

  // Initialize RAG Service
  useEffect(() => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (apiKey) {
      ragServiceRef.current = new RAGService(apiKey);
    } else {
      setError("Gemini API Key is missing. Please check your environment variables.");
    }
  }, []);

  // Load session from localStorage for guest or initial load
  useEffect(() => {
    if (!user && isAuthReady) {
      const savedMessages = localStorage.getItem('pdf-chat-messages');
      const savedChunks = localStorage.getItem('pdf-chat-chunks');
      const savedFileName = localStorage.getItem('pdf-chat-filename');
      const savedModel = localStorage.getItem('pdf-chat-model');

      if (savedModel) setSelectedModel(savedModel);

      if (savedMessages && savedChunks && savedFileName) {
        try {
          const parsedMessages = JSON.parse(savedMessages).map((msg: any) => ({
            ...msg,
            timestamp: new Date(msg.timestamp)
          }));
          const parsedChunks = JSON.parse(savedChunks);
          
          setMessages(parsedMessages);
          setFileName(savedFileName);
          if (ragServiceRef.current) {
            ragServiceRef.current.setChunks(parsedChunks);
          }
          setIsProcessed(true);
        } catch (err) {
          console.error("Failed to restore guest session:", err);
        }
      }
    }
  }, [user, isAuthReady]);

  // Save guest session to localStorage
  useEffect(() => {
    if (!user && isProcessed && ragServiceRef.current) {
      localStorage.setItem('pdf-chat-messages', JSON.stringify(messages));
      localStorage.setItem('pdf-chat-chunks', JSON.stringify(ragServiceRef.current.getChunks()));
      if (fileName) localStorage.setItem('pdf-chat-filename', fileName);
      localStorage.setItem('pdf-chat-model', selectedModel);
    }
  }, [messages, isProcessed, fileName, selectedModel, user]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, isTyping]);

  const saveMessageToFirestore = async (msg: Message) => {
    if (!user || !currentSessionId) return;
    const path = `users/${user.uid}/sessions/${currentSessionId}/messages`;
    try {
      await addDoc(collection(db, 'users', user.uid, 'sessions', currentSessionId, 'messages'), {
        id: msg.id,
        role: msg.role,
        content: msg.content,
        timestamp: msg.timestamp.toISOString()
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, path);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFile = e.target.files?.[0];
    if (!selectedFile || selectedFile.type !== 'application/pdf') {
      setError("Please upload a valid PDF file.");
      return;
    }

    setFile(selectedFile);
    setFileName(selectedFile.name);
    setIsProcessing(true);
    setIsProcessed(false);
    setError(null);

    try {
      if (ragServiceRef.current) {
        await ragServiceRef.current.processPDF(selectedFile);
        setIsProcessed(true);
        
        const welcomeMsg: Message = {
          id: 'welcome',
          role: 'assistant',
          content: `Successfully processed "${selectedFile.name}". You can now ask me questions about its content!`,
          timestamp: new Date()
        };
        setMessages([welcomeMsg]);

        // If user is logged in, create a session in Firestore
        if (user) {
          const sessionPath = `users/${user.uid}/sessions`;
          const chunks = ragServiceRef.current.getChunks();
          
          // Check if chunks fit in Firestore (approx 1MB limit)
          const chunksJson = JSON.stringify(chunks);
          const sessionData: any = {
            id: Date.now().toString(),
            userId: user.uid,
            fileName: selectedFile.name,
            model: selectedModel,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };

          if (chunksJson.length < 900000) { // Safety margin
            sessionData.chunks = chunks;
          } else {
            console.warn("Chunks too large for Firestore, will not be persisted.");
          }

          try {
            const sessionRef = await addDoc(collection(db, 'users', user.uid, 'sessions'), sessionData);
            setCurrentSessionId(sessionRef.id);
            
            // Save welcome message
            const welcomeMsgPath = `${sessionPath}/${sessionRef.id}/messages`;
            await addDoc(collection(db, 'users', user.uid, 'sessions', sessionRef.id, 'messages'), {
              id: welcomeMsg.id,
              role: welcomeMsg.role,
              content: welcomeMsg.content,
              timestamp: welcomeMsg.timestamp.toISOString()
            });
          } catch (err) {
            handleFirestoreError(err, OperationType.WRITE, sessionPath);
          }
        }
      }
    } catch (err: any) {
      console.error(err);
      setError(err.message || "Error processing PDF. Please try again.");
      setFile(null);
      setFileName(null);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleSendMessage = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!input.trim() || !isProcessed || isTyping) return;

    const userMessage: Message = {
      id: Date.now().toString(),
      role: 'user',
      content: input,
      timestamp: new Date()
    };

    // If not logged in, update local state
    if (!user) {
      setMessages(prev => [...prev, userMessage]);
    } else if (currentSessionId) {
      saveMessageToFirestore(userMessage);
    }
    
    const currentInput = input;
    setInput('');
    setIsTyping(true);
    setError(null);

    try {
      if (ragServiceRef.current) {
        const answer = await ragServiceRef.current.query(currentInput, selectedModel);
        const assistantMessage: Message = {
          id: (Date.now() + 1).toString(),
          role: 'assistant',
          content: answer,
          timestamp: new Date()
        };
        
        if (!user) {
          setMessages(prev => [...prev, assistantMessage]);
        } else if (currentSessionId) {
          saveMessageToFirestore(assistantMessage);
          // Update session updatedAt
          await setDoc(doc(db, 'users', user.uid, 'sessions', currentSessionId), {
            updatedAt: new Date().toISOString()
          }, { merge: true });
        }
      }
    } catch (err: any) {
      console.error(err);
      setError(err.message || "Error generating answer. Please try again.");
      
      const errorMessage: Message = {
        id: (Date.now() + 1).toString(),
        role: 'assistant',
        content: `⚠️ Error: ${err.message || "Failed to get a response. Please check your connection and try again."}`,
        timestamp: new Date()
      };
      
      if (!user) {
        setMessages(prev => [...prev, errorMessage]);
      }
    } finally {
      setIsTyping(false);
    }
  };

  const clearChat = () => {
    setMessages([]);
    setFile(null);
    setFileName(null);
    setIsProcessed(false);
    setCurrentSessionId(null);
    if (!user) {
      localStorage.removeItem('pdf-chat-messages');
      localStorage.removeItem('pdf-chat-chunks');
      localStorage.removeItem('pdf-chat-filename');
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const deleteSession = async (sessionId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!user) return;
    
    if (window.confirm("Are you sure you want to delete this session?")) {
      try {
        await setDoc(doc(db, 'users', user.uid, 'sessions', sessionId), { deleted: true }, { merge: true });
        if (currentSessionId === sessionId) {
          clearChat();
        }
      } catch (err) {
        console.error("Failed to delete session:", err);
      }
    }
  };

  const exportSession = () => {
    if (!isProcessed || !ragServiceRef.current) return;
    
    const sessionData = {
      fileName,
      messages,
      chunks: ragServiceRef.current.getChunks(),
      model: selectedModel,
      exportedAt: new Date().toISOString()
    };

    const blob = new Blob([JSON.stringify(sessionData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pdf-chat-session-${fileName?.replace(/\.[^/.]+$/, "")}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  if (!isAuthReady) {
    return (
      <div className="h-screen bg-zinc-950 flex items-center justify-center">
        <Loader2 className="w-8 h-8 text-indigo-500 animate-spin" />
      </div>
    );
  }

  if (!user) {
    return <Auth onAuthSuccess={() => {}} />;
  }

  return (
    <div className="flex h-screen bg-zinc-950 text-zinc-100 font-sans selection:bg-indigo-500/30">
      {/* Sidebar */}
      <aside className="w-80 border-r border-zinc-800 bg-zinc-900/50 flex flex-col">
        <div className="p-6 border-b border-zinc-800">
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-indigo-600 rounded-lg">
              <Bot className="w-6 h-6 text-white" />
            </div>
            <h1 className="text-xl font-bold tracking-tight">PDF Chat RAG</h1>
          </div>
          <p className="text-xs text-zinc-500">Intelligent document analysis powered by Gemini AI</p>
        </div>

        <div className="flex-1 p-6 overflow-y-auto space-y-6">
          <section>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">Recent Chats</h2>
              <button 
                onClick={clearChat}
                className="p-1 hover:bg-zinc-800 rounded-md text-zinc-500 hover:text-indigo-400 transition-colors"
                title="New Chat"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
            <div className="space-y-1 max-h-48 overflow-y-auto pr-2 custom-scrollbar">
              {sessions.length === 0 ? (
                <p className="text-[10px] text-zinc-600 italic px-2">No previous sessions</p>
              ) : (
                sessions.filter(s => !(s as any).deleted).map((session) => (
                  <div key={session.id} className="group relative">
                    <button
                      onClick={() => {
                        setCurrentSessionId(session.id);
                        setFileName(session.fileName);
                        setSelectedModel(session.model);
                        // Reset processed state, it will be re-evaluated in useEffect
                        setIsProcessed(false); 
                      }}
                      className={cn(
                        "w-full flex items-center gap-2 p-2 rounded-lg transition-all text-left text-xs",
                        currentSessionId === session.id 
                          ? "bg-indigo-600/10 text-indigo-100 border border-indigo-500/20" 
                          : "text-zinc-500 hover:bg-zinc-800/50"
                      )}
                    >
                      <FileText className={cn(
                        "w-3 h-3 shrink-0",
                        currentSessionId === session.id ? "text-indigo-400" : "text-zinc-600"
                      )} />
                      <span className="truncate flex-1 pr-6">{session.fileName}</span>
                    </button>
                    <button 
                      onClick={(e) => deleteSession(session.id, e)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-zinc-600 hover:text-red-400 opacity-0 group-hover:opacity-100 transition-all"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>

          <section>
            <h2 className="text-xs font-semibold text-zinc-500 uppercase tracking-wider mb-4">AI Model</h2>
            <div className="space-y-2">
              {MODELS.map((model) => (
                <button
                  key={model.id}
                  onClick={() => setSelectedModel(model.id)}
                  className={cn(
                    "w-full flex items-center gap-3 p-3 rounded-xl transition-all text-left border",
                    selectedModel === model.id 
                      ? "bg-indigo-600/10 border-indigo-500/50 text-indigo-100" 
                      : "bg-zinc-800/30 border-transparent text-zinc-400 hover:bg-zinc-800/50"
                  )}
                >
                  <div className={cn(
                    "p-2 rounded-lg",
                    selectedModel === model.id ? "bg-indigo-600 text-white" : "bg-zinc-800 text-zinc-500"
                  )}>
                    <Cpu className="w-4 h-4" />
                  </div>
                  <div>
                    <p className="text-sm font-medium">{model.name}</p>
                    <p className="text-[10px] opacity-60">{model.description}</p>
                  </div>
                </button>
              ))}
            </div>
          </section>

          <section>
            <h2 className="text-xs font-semibold text-zinc-500 uppercase tracking-wider mb-4">Document</h2>
            <div 
              onClick={() => fileInputRef.current?.click()}
              className={cn(
                "group relative border-2 border-dashed rounded-xl p-6 transition-all cursor-pointer flex flex-col items-center justify-center gap-3 text-center",
                isProcessed ? "border-emerald-500/50 bg-emerald-500/5" : "border-zinc-700 hover:border-indigo-500 hover:bg-indigo-500/5",
                isProcessing && "opacity-50 pointer-events-none"
              )}
            >
              <input 
                type="file" 
                ref={fileInputRef}
                onChange={handleFileUpload}
                accept=".pdf"
                className="hidden"
              />
              
              {isProcessing ? (
                <Loader2 className="w-8 h-8 text-indigo-500 animate-spin" />
              ) : isProcessed ? (
                <CheckCircle2 className="w-8 h-8 text-emerald-500" />
              ) : (
                <Upload className="w-8 h-8 text-zinc-500 group-hover:text-indigo-500 transition-colors" />
              )}
              
              <div className="max-w-full px-2">
                <p className="text-sm font-medium truncate">
                  {fileName || "Upload PDF"}
                </p>
                <p className="text-xs text-zinc-500 mt-1">
                  {isProcessing ? "Processing chunks..." : isProcessed ? "Ready to chat" : "Max 10MB recommended"}
                </p>
              </div>
            </div>
          </section>

          {isProcessed && (
            <section className="space-y-2">
              <h2 className="text-xs font-semibold text-zinc-500 uppercase tracking-wider mb-4">Actions</h2>
              <button 
                onClick={exportSession}
                className="w-full flex items-center justify-between p-3 rounded-lg bg-indigo-600/10 hover:bg-indigo-600/20 text-indigo-400 transition-all text-sm group border border-indigo-500/20"
              >
                <span className="flex items-center gap-2">
                  <Download className="w-4 h-4" />
                  Export Session
                </span>
                <ChevronRight className="w-4 h-4 opacity-0 group-hover:opacity-100 transition-opacity" />
              </button>
              <button 
                onClick={clearChat}
                className="w-full flex items-center justify-between p-3 rounded-lg bg-zinc-800/50 hover:bg-red-500/10 hover:text-red-400 transition-all text-sm group"
              >
                <span className="flex items-center gap-2">
                  <Trash2 className="w-4 h-4" />
                  Clear Session
                </span>
                <ChevronRight className="w-4 h-4 opacity-0 group-hover:opacity-100 transition-opacity" />
              </button>
            </section>
          )}

          {error && (
            <div className="p-4 rounded-lg bg-red-500/10 border border-red-500/20 space-y-3">
              <div className="flex gap-3">
                <AlertCircle className="w-5 h-5 text-red-500 shrink-0" />
                <p className="text-xs text-red-400 leading-relaxed">{error}</p>
              </div>
              {error.includes("PDF") && (
                <button 
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full py-2 px-3 bg-red-500/20 hover:bg-red-500/30 text-red-400 text-[10px] font-medium rounded-lg transition-colors border border-red-500/30"
                >
                  Try Different File
                </button>
              )}
            </div>
          )}
        </div>

        <UserProfile />
      </aside>

      {/* Main Chat Area */}
      <main className="flex-1 flex flex-col relative">
        {/* Header */}
        <header className="h-16 border-b border-zinc-800 flex items-center justify-between px-8 bg-zinc-950/50 backdrop-blur-sm z-10">
          <div className="flex items-center gap-3">
            <MessageSquare className="w-5 h-5 text-indigo-500" />
            <h2 className="font-semibold">Chat Interface</h2>
          </div>
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2 text-[10px] font-mono text-zinc-500 bg-zinc-900 px-2 py-1 rounded border border-zinc-800">
              <Cpu className="w-3 h-3" />
              {MODELS.find(m => m.id === selectedModel)?.name.toUpperCase()}
            </div>
            {isProcessed && (
              <div className="flex items-center gap-2 text-[10px] font-mono text-zinc-500 bg-zinc-900 px-2 py-1 rounded border border-zinc-800">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                CONTEXT LOADED
              </div>
            )}
          </div>
        </header>

        {/* Messages */}
        <div 
          ref={scrollRef}
          className="flex-1 overflow-y-auto p-8 space-y-8 scroll-smooth"
        >
          {messages.length === 0 && !isProcessing && (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-4">
              <div className="w-16 h-16 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center mb-4">
                <FileText className="w-8 h-8 text-zinc-700" />
              </div>
              <h3 className="text-xl font-semibold">No Document Loaded</h3>
              <p className="text-zinc-500 text-sm">
                Upload a PDF document to start a conversation. Our AI will analyze the content and provide accurate answers based on the text.
              </p>
            </div>
          )}

          <AnimatePresence initial={false}>
            {messages.map((msg) => (
              <motion.div
                key={msg.id}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                className={cn(
                  "flex gap-4 max-w-3xl",
                  msg.role === 'user' ? "ml-auto flex-row-reverse" : "mr-auto"
                )}
              >
                <div className={cn(
                  "w-8 h-8 rounded-lg flex items-center justify-center shrink-0",
                  msg.role === 'user' ? "bg-indigo-600" : "bg-zinc-800"
                )}>
                  {msg.role === 'user' ? <User className="w-4 h-4" /> : <Bot className="w-4 h-4" />}
                </div>
                <div className={cn(
                  "space-y-1",
                  msg.role === 'user' ? "text-right" : "text-left"
                )}>
                  <div className={cn(
                    "p-4 rounded-2xl text-sm leading-relaxed shadow-sm",
                    msg.role === 'user' 
                      ? "bg-indigo-600 text-white rounded-tr-none" 
                      : "bg-zinc-900 border border-zinc-800 text-zinc-200 rounded-tl-none"
                  )}>
                    {msg.content}
                  </div>
                  <p className="text-[10px] text-zinc-600 px-1">
                    {msg.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </p>
                </div>
              </motion.div>
            ))}
          </AnimatePresence>

          {isTyping && (
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="flex gap-4 mr-auto"
            >
              <div className="w-8 h-8 rounded-lg bg-zinc-800 flex items-center justify-center shrink-0">
                <Bot className="w-4 h-4" />
              </div>
              <div className="bg-zinc-900 border border-zinc-800 p-4 rounded-2xl rounded-tl-none">
                <div className="flex gap-1">
                  <span className="w-1.5 h-1.5 bg-zinc-600 rounded-full animate-bounce [animation-delay:-0.3s]" />
                  <span className="w-1.5 h-1.5 bg-zinc-600 rounded-full animate-bounce [animation-delay:-0.15s]" />
                  <span className="w-1.5 h-1.5 bg-zinc-600 rounded-full animate-bounce" />
                </div>
              </div>
            </motion.div>
          )}
        </div>

        {/* Input Area */}
        <div className="p-8 bg-gradient-to-t from-zinc-950 via-zinc-950 to-transparent">
          <form 
            onSubmit={handleSendMessage}
            className={cn(
              "max-w-3xl mx-auto relative group transition-all",
              !isProcessed && "opacity-50 pointer-events-none grayscale"
            )}
          >
            <input 
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={isProcessed ? "Ask a question about the document..." : "Upload a PDF to start chatting"}
              className="w-full bg-zinc-900 border border-zinc-800 rounded-2xl py-4 pl-6 pr-16 focus:outline-none focus:ring-2 focus:ring-indigo-500/50 focus:border-indigo-500 transition-all placeholder:text-zinc-600"
            />
            <button 
              type="submit"
              disabled={!input.trim() || isTyping}
              className="absolute right-3 top-1/2 -translate-y-1/2 p-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-zinc-800 disabled:text-zinc-600 text-white rounded-xl transition-all shadow-lg"
            >
              <Send className="w-5 h-5" />
            </button>
          </form>
          <p className="text-center text-[10px] text-zinc-600 mt-4">
            AI can make mistakes. Verify important information from the source document.
          </p>
        </div>
      </main>
    </div>
  );
}
