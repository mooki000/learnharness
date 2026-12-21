import {
	handleLiveChangeRequest,
	handleLiveEventsRequest,
	handleLivePreviewRequest,
	handleLiveStartRequest,
	handleLiveStopRequest,
} from "@/src/server";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, ctx: Context) {
	return handleLiveStartRequest((await ctx.params).id, request);
}

export async function GET(request: Request, ctx: Context) {
	const { id } = await ctx.params;
	const preview = new URL(request.url).searchParams.get("preview");
	return preview ? handleLivePreviewRequest(id, preview) : handleLiveEventsRequest(id, request);
}

export async function PATCH(request: Request, ctx: Context) {
	return handleLiveChangeRequest((await ctx.params).id, request);
}

export async function DELETE(request: Request, ctx: Context) {
	return handleLiveStopRequest((await ctx.params).id, request);
}
