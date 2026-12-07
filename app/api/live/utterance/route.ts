import { handleUtteranceStartRequest, handleUtteranceStateRequest, handleUtteranceStopRequest } from "@/src/server";

/** FORK: one spoken answer, written down (src/server/live/utterance.ts). */
export async function POST(request: Request) {
	return handleUtteranceStartRequest(request);
}

export async function GET(request: Request) {
	return handleUtteranceStateRequest(request);
}

export async function DELETE(request: Request) {
	return handleUtteranceStopRequest(request);
}
