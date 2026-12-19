import { drillHttp } from "../../../../server/drill-backend";

export async function POST(request: Request, context: { params: Promise<{ action: string }> }) {
  return drillHttp(request, (await context.params).action);
}
