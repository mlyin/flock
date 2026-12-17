import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase/server";
import { getWebChatHistory } from "@/lib/sms-server";
import FlockChat from "@/components/FlockChat";

export const dynamic = "force-dynamic";

export default async function ChatPage() {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=/chat");
  }

  const initial = await getWebChatHistory(user.id, 80);

  return (
    <FlockChat
      initialMessages={initial.messages}
      phone={initial.phone}
      hasImessage={initial.hasImessage}
    />
  );
}
