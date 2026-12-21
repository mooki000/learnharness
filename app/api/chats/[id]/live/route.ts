import {
	handleLiveEventsRequest,
	handleLiveHandoffRequest,
	handleLivePreviewRequest,
	handleLivePauseRequest,
	handleLiveStartRequest,
	handleLiveStopRequest,
} from "@/src/server";

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
	const { id } = await ctx.params;
	return handleLiveStartRequest(id, request);
}

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
	const { id } = await ctx.params;
	const preview = new URL(request.url).searchParams.get("preview");
	if (preview) return handleLivePreviewRequest(id, preview);
	return handleLiveEventsRequest(id, request);
}

export async function PUT(request: Request, ctx: { params: Promise<{ id: string }> }) {
	const { id } = await ctx.params;
	return handleLiveHandoffRequest(id, request);
}

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }) {
	const { id } = await ctx.params;
	return handleLivePauseRequest(id, request);
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
	const { id } = await ctx.params;
	return handleLiveStopRequest(id, request);
}
