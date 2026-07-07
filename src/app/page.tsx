"use client";
import { Button, Input, Panel, Select } from "@tutla/design";
import { useRef, useState } from "react";

type Platform = "instagram" | "discord";
type Side = "me" | "them";

interface Message {
  id: number;
  side: Side;
  text: string;
  time: string;
  name: string;
  avatar: string;
  color: string;
  seen: boolean;
  seenText: string;
}

interface Contact {
  name: string;
  avatar: string;
  verified: boolean;
  active: boolean;
}

/** Networks we can resolve a pfp for by username (keyless, via /api/pfp). */
const PFP_PROVIDERS = [
  { value: "instagram", label: "Instagram" },
  { value: "titter", label: "twitter" },
  { value: "github", label: "GitHub" },
  { value: "youtube", label: "YouTube" },
] as const;

/**
 * Resolve a pfp by username through our own /api/pfp endpoint (keyless).
 * Instagram uses Instagram's own public web endpoint; other networks fall back
 * to unavatar server-side. Absolute URL so the render step can fetch it too.
 */
function pfpUrl(provider: string, username: string): string {
  const u = encodeURIComponent(username.trim().replace(/^@/, ""));
  return `/api/pfp?platform=${provider}&username=${u}`;
}

let nextId = 100;

const DEFAULT_MESSAGES: Message[] = [
  { id: 1, side: "them", text: "yo i like men fr", time: "10:30 AM", name: "grooter", avatar: "", color: "#ffffff", seen: false, seenText: "Seen" },
  { id: 2, side: "me", text: "same gng", time: "10:31 AM", name: "You", avatar: "", color: "#ffffff", seen: true, seenText: "Seen" },
];

/** Avatar picker: paste URL, upload a local file (no backend), or load by username. */
function AvatarField({
  value,
  onChange,
  defaultProvider,
}: {
  value: string;
  onChange: (v: string) => void;
  defaultProvider: string;
}) {
  const [username, setUsername] = useState("");
  const [provider, setProvider] = useState(defaultProvider);
  const fileRef = useRef<HTMLInputElement>(null);

  const handleFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => onChange(String(reader.result));
    reader.readAsDataURL(file);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        {value ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={value} alt="" className="w-9 h-9 rounded-full object-cover border border-white/10" />
        ) : (
          <div className="w-9 h-9 rounded-full bg-white/10 flex-none" />
        )}
        <Input
          className="flex-1"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Avatar URL"
        />
        <Button size="sm" variant="ghost" onClick={() => fileRef.current?.click()}>
          Upload
        </Button>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={handleFile} />
      </div>
      <div className="flex items-center gap-2">
        <Select
          options={PFP_PROVIDERS.map((p) => ({ value: p.value, label: p.label }))}
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
        />
        <Input
          className="flex-1"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="username"
        />
        <Button
          size="sm"
          variant="ghost"
          onClick={() => username.trim() && onChange(pfpUrl(provider, username))}
        >
          Load pfp
        </Button>
      </div>
    </div>
  );
}

export default function Home() {
  const [platform, setPlatform] = useState<Platform>("instagram");
  const [contact, setContact] = useState<Contact>({
    name: "grooter",
    avatar: "/api/pfp?platform=instagram&username=grooter",
    verified: true,
    active: true,
  });
  const [messages, setMessages] = useState<Message[]>(DEFAULT_MESSAGES);
  const [showProfile, setShowProfile] = useState(true);
  const [showTimestamps, setShowTimestamps] = useState(true);

  const [previewUrl, setPreviewUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const updateMessage = (id: number, patch: Partial<Message>) =>
    setMessages((ms) => ms.map((m) => (m.id === id ? { ...m, ...patch } : m)));

  const addMessage = (side: Side) =>
    setMessages((ms) => [
      ...ms,
      {
        id: nextId++,
        side,
        text: "",
        time: "",
        name: side === "them" ? contact.name : "You",
        avatar: "",
        color: "#ffffff",
        seen: false,
        seenText: "Seen",
      },
    ]);

  const removeMessage = (id: number) => setMessages((ms) => ms.filter((m) => m.id !== id));

  const move = (id: number, dir: -1 | 1) =>
    setMessages((ms) => {
      const i = ms.findIndex((m) => m.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= ms.length) return ms;
      const copy = [...ms];
      [copy[i], copy[j]] = [copy[j], copy[i]];
      return copy;
    });

  const handleGenerate = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform,
          contact,
          messages,
          options: { showProfile, showTimestamps },
        }),
      });
      if (!res.ok) throw new Error(`Render failed (${res.status})`);
      const blob = await res.blob();
      setPreviewUrl((old) => {
        if (old) URL.revokeObjectURL(old);
        return URL.createObjectURL(blob);
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setLoading(false);
    }
  };

  const isIg = platform === "instagram";

  return (
    <Panel className="min-h-screen bg-[#0d0d0f] text-white p-6">
      <h1 className="text-2xl font-bold mb-1">Fake Message Gen</h1>
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_420px] items-start">
        {/* ---------------- Editor ---------------- */}
        <div className="space-y-5">
          <div className="max-w-xs">
            <label className="block text-xs uppercase tracking-wider text-white/40 mb-1">shi ur using</label>
            <Select
              options={[
                { value: "instagram", label: "Instagram" },
                { value: "discord", label: "Discord" },
              ]}
              value={platform}
              onChange={(e) => setPlatform(e.target.value as Platform)}
            />
          </div>

          {isIg && (
            <div className="rounded-xl border border-white/10 bg-white/[0.02] p-4 space-y-3">
              <h2 className="font-semibold text-sm">Profile thing</h2>
              <Input value={contact.name} onChange={(e) => setContact({ ...contact, name: e.target.value })} placeholder="Username" />
              <AvatarField value={contact.avatar} onChange={(v) => setContact({ ...contact, avatar: v })} defaultProvider="instagram" />
              <div className="flex gap-6 text-sm">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={contact.verified} onChange={(e) => setContact({ ...contact, verified: e.target.checked })} />
                  Verified badge
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={contact.active} onChange={(e) => setContact({ ...contact, active: e.target.checked })} />
                  Active now
                </label>

                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={showProfile} onChange={(e) => setShowProfile(e.target.checked)} />
                  Profile info
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={showTimestamps} onChange={(e) => setShowTimestamps(e.target.checked)} />
                  Timestamps
                </label>
              </div>
            </div>
          )}

          <div className="space-y-3">
            <h2 className="font-semibold text-sm">Messages</h2>
            {messages.map((m, i) => (
              <div key={m.id} className="rounded-xl border border-white/10 bg-white/[0.02] p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-white/40">#{i + 1}</span>
                    <Select
                      options={
                        isIg
                          ? [{ value: "them", label: "Them" }, { value: "me", label: "Me" }]
                          : [{ value: "them", label: "Message" }]
                      }
                      value={m.side}
                      onChange={(e) => updateMessage(m.id, { side: e.target.value as Side })}
                    />
                  </div>
                  <div className="flex items-center gap-1">
                    <Button size="sm" variant="ghost" onClick={() => move(m.id, -1)} disabled={i === 0}>↑</Button>
                    <Button size="sm" variant="ghost" onClick={() => move(m.id, 1)} disabled={i === messages.length - 1}>↓</Button>
                    <Button size="sm" variant="danger" onClick={() => removeMessage(m.id)}>✕</Button>
                  </div>
                </div>

                <textarea
                  className="w-full p-2 rounded bg-[#1a1a1d] border border-white/10 text-sm"
                  value={m.text}
                  onChange={(e) => updateMessage(m.id, { text: e.target.value })}
                  placeholder="shi you wanna put"
                  rows={2}
                />

                <div className="grid grid-cols-2 gap-2">
                  <Input value={m.time} onChange={(e) => updateMessage(m.id, { time: e.target.value })} placeholder={isIg ? "time you sent ts" : "Today at 9:24 PM"} />
                  {isIg && m.side === "me" ? (
                    <div className="flex items-center gap-2 px-1">
                      <label className="flex items-center gap-2 text-sm whitespace-nowrap">
                        <input type="checkbox" checked={m.seen} onChange={(e) => updateMessage(m.id, { seen: e.target.checked })} />
                        Seen
                      </label>
                      {m.seen && (
                        <Input
                          className="flex-1"
                          value={m.seenText}
                          onChange={(e) => updateMessage(m.id, { seenText: e.target.value })}
                          placeholder="Seen"
                        />
                      )}
                    </div>
                  ) : (
                    <Input value={m.name} onChange={(e) => updateMessage(m.id, { name: e.target.value })} placeholder="person who sent" />
                  )}
                </div>
                <p className="text-xs text-white/40">*Leave time empty if its like together</p>

                {/* Person editor: avatar for Discord messages, or IG "them" overrides */}
                {(!isIg || m.side === "them") && (
                  <details className="text-sm">
                    <summary className="cursor-pointer text-white/50 select-none">Person editor</summary>
                    <div className="pt-3 space-y-3">
                      {!isIg && (
                        <div className="flex items-center gap-2">
                          <span className="text-white/50 text-xs w-20">Name color</span>
                          <input type="color" value={m.color} onChange={(e) => updateMessage(m.id, { color: e.target.value })} className="h-8 w-14 bg-transparent" />
                          <Input className="flex-1" value={m.color} onChange={(e) => updateMessage(m.id, { color: e.target.value })} placeholder="#ffffff" />
                        </div>
                      )}
                      <AvatarField value={m.avatar} onChange={(v) => updateMessage(m.id, { avatar: v })} defaultProvider={isIg ? "instagram" : "x"} />
                      {isIg && <p className="text-xs text-white/40">leave pfp blank if u wanna use teh first image</p>}
                    </div>
                  </details>
                )}
              </div>
            ))}

            <div className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={() => addMessage("them")}>+ Add message (them)</Button>
              {isIg && <Button size="sm" variant="ghost" onClick={() => addMessage("me")}>+ Add message (me)</Button>}
            </div>
          </div>

          <div className="flex items-center gap-3 pt-2">
            <Button onClick={handleGenerate} disabled={loading}>
              {loading ? "Generating…" : "Generate image"}
            </Button>
            {error && <span className="text-sm text-red-400">{error}</span>}
          </div>
        </div>

        {/* ---------------- Preview ---------------- */}
        <div className="lg:sticky lg:top-6">
          <h2 className="text-sm font-semibold mb-2 text-white/60">Preview</h2>
          <div className="rounded-xl border border-white/10 bg-[#1a1a1d] p-4 min-h-[200px] flex items-center justify-center">
            {previewUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={previewUrl} alt="preview" className="max-w-full rounded-lg" />
            ) : (
              <span className="text-white/30 text-sm">Click &ldquo;Generate image&rdquo; to render</span>
            )}
          </div>
          {previewUrl && (
            <a href={previewUrl} download={`${platform}-message.png`} className="inline-block mt-3 text-sm text-blue-400 hover:underline">
              Download PNG
            </a>
          )}
        </div>
      </div>
    </Panel>
  );
}
