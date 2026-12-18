import { GoogleAuth } from "google-auth-library";

import { env } from "../config/env";
import { supabase } from "../db/supabase";

export interface PushMessage {
  title: string;
  body: string;
  data: Record<string, string>;
}

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

const AT_ONCE = 20;
let cached: { auth: GoogleAuth; projectId: string } | null | undefined;

/** Null until FIREBASE_SERVICE_ACCOUNT is set. The inbox in the app works without it. */
function firebase() {
  if (cached !== undefined) return cached;
  cached = null;
  if (!env.firebaseServiceAccount) return cached;
  try {
    const raw = env.firebaseServiceAccount.trim();
    const account = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8")) as ServiceAccount;
    if (!account.project_id || !account.client_email || !account.private_key) throw new Error("fields are missing");
    cached = {
      auth: new GoogleAuth({ credentials: account, scopes: ["https://www.googleapis.com/auth/firebase.messaging"] }),
      projectId: account.project_id,
    };
  } catch {
    // The value itself is never logged: it holds a private key.
    console.error("FIREBASE_SERVICE_ACCOUNT is not a valid service account file. Push notifications are off.");
  }
  return cached;
}

export function pushReady(): boolean {
  return firebase() !== null;
}

/** Sends to every phone these people use. Returns how many people it reached. */
export async function sendPush(messages: Map<string, PushMessage>): Promise<number> {
  const client = firebase();
  if (!client || messages.size === 0) return 0;

  const userIds = [...messages.keys()];
  const devices: { token: string; user_id: string }[] = [];
  for (let from = 0; from < userIds.length; from += 200) {
    const { data, error } = await supabase.from("push_devices").select("token, user_id").in("user_id", userIds.slice(from, from + 200));
    if (error) throw new Error(error.message);
    devices.push(...((data ?? []) as typeof devices));
  }
  if (devices.length === 0) return 0;

  let token: string | null | undefined;
  try {
    token = await client.auth.getAccessToken();
  } catch (error) {
    // A wrong or deleted key must not undo what is already in the inbox.
    console.error("Firebase refused the service account", error instanceof Error ? error.message : error);
    return 0;
  }
  const reached = new Set<string>();
  const gone: string[] = [];
  const queue = [...devices];
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
      for (let device = queue.shift(); device; device = queue.shift()) {
        const message = messages.get(device.user_id)!;
        try {
          const response = await fetch(`https://fcm.googleapis.com/v1/projects/${client.projectId}/messages:send`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              message: {
                token: device.token,
                notification: { title: message.title, body: message.body },
                data: message.data,
                android: { priority: "HIGH", notification: { channel_id: "invomatch" } },
                apns: { payload: { aps: { sound: "default" } } },
              },
            }),
            signal: AbortSignal.timeout(15_000),
          });
          if (response.ok) {
            reached.add(device.user_id);
          } else {
            const text = await response.text();
            // The app was removed or the phone got a new token.
            if (response.status === 404 || text.includes("UNREGISTERED")) gone.push(device.token);
            else console.error("Push failed", response.status, text.slice(0, 300));
          }
        } catch (error) {
          console.error("Push failed", error instanceof Error ? error.message : error);
        }
      }
    })
  );
  if (gone.length > 0) await supabase.from("push_devices").delete().in("token", gone);
  return reached.size;
}
