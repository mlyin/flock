import { getAutopilotWorkspace } from "@/app/automation-actions";
import AutopilotPanel from "@/components/AutopilotPanel";
import "../autopilot.css";

export const dynamic = "force-dynamic";

export default async function AutopilotPage() {
  const workspace = await getAutopilotWorkspace();
  const serverNowMs = Date.now();

  return (
    <>
      <div className="pagehead">
        <h1>Listing Autopilot</h1>
        <p>
          Keep listings fresh, bump active closets, send floor-protected offers to likers, and
          schedule markdowns — without ever breaching a floor price.
        </p>
      </div>

      <AutopilotPanel
        initialRules={workspace.rules}
        recentRuns={workspace.recentRuns}
        stats={workspace.stats}
        hasReadyNode={workspace.hasReadyNode}
        nodeStatus={workspace.nodeStatus}
        nodeUrl={workspace.nodeUrl}
        serverNowMs={serverNowMs}
      />
    </>
  );
}
