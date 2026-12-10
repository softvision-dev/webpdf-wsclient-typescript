import {expect} from "chai";
import {after, afterEach, before, it, suite} from "mocha";
import {AddressInfo} from "node:net";
import {createServer, IncomingHttpHeaders, IncomingMessage, Server, ServerResponse} from "node:http";
import {AxiosProgressEvent} from "axios";
import {RestWebServiceDocument, RestWebServiceDocumentManager} from "../../../main/typescript";
import {DocumentFile} from "../../../main/typescript/generated-sources";
import {createHttpStubSession} from "./StubRestSession";

/**
 * The client-side request timeout: an upload that never completes fails after this time instead of hanging.
 * Answering a request on the loopback interface takes milliseconds, so this leaves ample headroom.
 */
const REQUEST_TIMEOUT_MILLIS: number = 3000;

/**
 * The id the local server assigns to the uploaded document; the client learns it only from the redirect target.
 */
const DOCUMENT_ID: string = "4f1c2b7e-redirect";

/**
 * A request as the local server received it.
 */
interface ReceivedRequest {
	method: string;
	path: string;
	headers: IncomingHttpHeaders;
	body: Buffer;
}

/**
 * Asserts that an upload was sent with a fixed length: it announces its size in {@code Content-Length}, matching
 * the body the server received, it is not chunked, and its body carries the complete file content.
 *
 * @param upload  The upload request as the server received it.
 * @param content The file content that was uploaded.
 */
function expectCompleteFixedLengthUpload(upload: ReceivedRequest, content: Buffer): void {
	expect(upload.headers["content-length"]).to.equal(String(upload.body.length));
	expect(upload.headers["transfer-encoding"]).to.equal(undefined);
	expect(upload.body.indexOf(content)).to.be.at.least(0);
}

/**
 * A minimal local stand-in for the document endpoints of the webPDF server: like the real server it answers an
 * upload ({@code POST documents}) and an update ({@code PUT documents/{documentId}}) with {@code 303 See Other} on
 * {@code documents/{documentId}/info}, which delivers the {@code DocumentFile} JSON. The reported file size is the
 * size of the last upload body the server received, so a test can tell which upload the follow-up request reflects.
 */
class RedirectingDocumentServer {
	public readonly received: Array<ReceivedRequest> = [];
	private readonly server: Server;
	private fileSize: number = 0;

	public constructor() {
		this.server = createServer((request: IncomingMessage, response: ServerResponse): void => {
			let chunks: Array<Buffer> = [];
			request.on("data", (chunk: Buffer): void => {
				chunks.push(chunk);
			});
			// Like the real server, the upload is answered only after its body has been read completely.
			request.on("end", (): void => {
				let path: string = new URL(request.url as string, "http://localhost").pathname;
				let body: Buffer = Buffer.concat(chunks);
				this.received.push({
					method: request.method as string,
					path: path,
					headers: request.headers,
					body: body
				});
				this.answer(request.method as string, path, body, response);
			});
		});
	}

	/**
	 * Starts listening on an ephemeral loopback port.
	 *
	 * @return The webPDF base URL of the server.
	 */
	public async start(): Promise<URL> {
		await new Promise<void>((resolve: () => void): void => {
			this.server.listen(0, "127.0.0.1", resolve);
		});
		let address: AddressInfo = this.server.address() as AddressInfo;
		return new URL("http://127.0.0.1:" + address.port + "/webPDF");
	}

	/**
	 * Drops the recorded requests and the document state, and closes every connection still open (a hanging
	 * upload keeps its socket open), so each test starts from a clean server.
	 */
	public reset(): void {
		this.received.length = 0;
		this.fileSize = 0;
		this.server.closeAllConnections();
	}

	/**
	 * Closes all open connections and stops the server.
	 */
	public async stop(): Promise<void> {
		this.server.closeAllConnections();
		await new Promise<void>((resolve: () => void): void => {
			this.server.close((): void => resolve());
		});
	}

	private answer(method: string, path: string, body: Buffer, response: ServerResponse): void {
		let documentPath: string = "/webPDF/rest/documents/" + DOCUMENT_ID;
		if ((method === "POST" && path === "/webPDF/rest/documents") || (method === "PUT" && path === documentPath)) {
			this.fileSize = body.length;
			let address: AddressInfo = this.server.address() as AddressInfo;
			response.writeHead(303, {"Location": "http://127.0.0.1:" + address.port + documentPath + "/info"});
			response.end();
		} else if (method === "GET" && path === documentPath + "/info") {
			response.writeHead(200, {"Content-Type": "application/json"});
			response.end(JSON.stringify({
				documentId: DOCUMENT_ID,
				fileName: "contract",
				fileExtension: "pdf",
				mimeType: "application/pdf",
				fileSize: this.fileSize
			}));
		} else {
			response.writeHead(404);
			response.end();
		}
	}
}

suite("RestDocumentManagerRedirectTest", function (): void {
	// A green run takes milliseconds; the explicit limit only bounds a failing run above the client timeout.
	this.timeout(REQUEST_TIMEOUT_MILLIS + 3000);

	let server: RedirectingDocumentServer = new RedirectingDocumentServer();
	let serverUrl: URL;

	before(async function (): Promise<void> {
		serverUrl = await server.start();
	});

	afterEach(function (): void {
		server.reset();
	});

	after(async function (): Promise<void> {
		await server.stop();
	});

	it("uploadDocument follows the 303 answer of the upload and returns the document named by the redirect target",
		async function (): Promise<void> {
			let manager: RestWebServiceDocumentManager =
				new RestWebServiceDocumentManager(createHttpStubSession(serverUrl, REQUEST_TIMEOUT_MILLIS));
			let payload: Buffer = Buffer.from("%PDF-1.7 upload");

			let document: RestWebServiceDocument =
				await manager.uploadDocument(payload as unknown as Blob, "contract.pdf");

			expect(document.getDocumentId()).to.equal(DOCUMENT_ID);
			expect(document.getDocumentFile().fileName).to.equal("contract");
			expect(manager.containsDocument(DOCUMENT_ID)).to.equal(true);
			let upload: ReceivedRequest = server.received[0];
			expect(upload.method).to.equal("POST");
			expect(upload.path).to.equal("/webPDF/rest/documents");
			expect(upload.body.toString("latin1")).to.contain("%PDF-1.7 upload").and.to.contain("contract.pdf");
			expectCompleteFixedLengthUpload(upload, payload);
			expect(server.received[1].method).to.equal("GET");
			expect(server.received[1].path).to.equal("/webPDF/rest/documents/" + DOCUMENT_ID + "/info");
		});

	it("uploadDocument with a progress callback follows the 303 answer of the upload and reports upload progress",
		async function (): Promise<void> {
			let manager: RestWebServiceDocumentManager =
				new RestWebServiceDocumentManager(createHttpStubSession(serverUrl, REQUEST_TIMEOUT_MILLIS));
			// Several hundred KiB of varying bytes, so the body spans many socket writes like a real file does and
			// a truncated or reordered body cannot contain the complete content.
			let payload: Buffer = Buffer.alloc(384 * 1024);
			for (let index: number = 0; index < payload.length; index++) {
				payload[index] = index % 251;
			}
			let progressEvents: Array<AxiosProgressEvent> = [];

			let document: RestWebServiceDocument = await manager.uploadDocument(
				payload as unknown as Blob,
				"contract.pdf",
				{
					onProgress: (event: AxiosProgressEvent): void => {
						progressEvents.push(event);
					}
				}
			);

			expect(document.getDocumentId()).to.equal(DOCUMENT_ID);
			expect(manager.containsDocument(DOCUMENT_ID)).to.equal(true);
			let upload: ReceivedRequest = server.received[0];
			expect(upload.method).to.equal("POST");
			expect(upload.path).to.equal("/webPDF/rest/documents");
			expectCompleteFixedLengthUpload(upload, payload);
			expect(server.received[1].method).to.equal("GET");
			expect(server.received[1].path).to.equal("/webPDF/rest/documents/" + DOCUMENT_ID + "/info");
			expect(progressEvents.length).to.be.at.least(1);
		});

	it("uploadDocument of an empty file follows the 303 answer of the upload and sends the upload with a fixed length",
		async function (): Promise<void> {
			let manager: RestWebServiceDocumentManager =
				new RestWebServiceDocumentManager(createHttpStubSession(serverUrl, REQUEST_TIMEOUT_MILLIS));
			let payload: Buffer = Buffer.alloc(0);

			let document: RestWebServiceDocument =
				await manager.uploadDocument(payload as unknown as Blob, "contract.pdf");

			expect(document.getDocumentId()).to.equal(DOCUMENT_ID);
			let upload: ReceivedRequest = server.received[0];
			expect(upload.method).to.equal("POST");
			expect(upload.path).to.equal("/webPDF/rest/documents");
			// An empty content is contained in any body, so only the file part itself shows that the upload is whole.
			expectCompleteFixedLengthUpload(upload, payload);
			expect(upload.body.toString("latin1")).to.contain("filename=\"contract.pdf\"");
			expect(server.received[1].method).to.equal("GET");
			expect(server.received[1].path).to.equal("/webPDF/rest/documents/" + DOCUMENT_ID + "/info");
		});

	it("updateDocument follows the 303 answer of the update and returns the document file of the redirect target",
		async function (): Promise<void> {
			let manager: RestWebServiceDocumentManager =
				new RestWebServiceDocumentManager(createHttpStubSession(serverUrl, REQUEST_TIMEOUT_MILLIS));
			// The document is registered without an upload body, so only the update itself can make this test fail.
			await manager.synchronizeDocument(new DocumentFile({documentId: DOCUMENT_ID}));
			server.received.length = 0;
			let payload: Buffer = Buffer.from("%PDF-1.7 updated content");

			let document: RestWebServiceDocument =
				await manager.updateDocument(DOCUMENT_ID, payload as unknown as Blob);

			let update: ReceivedRequest = server.received[0];
			expect(update.method).to.equal("PUT");
			expect(update.path).to.equal("/webPDF/rest/documents/" + DOCUMENT_ID);
			expect(update.body.toString("latin1")).to.contain("%PDF-1.7 updated content");
			expect(server.received[1].method).to.equal("GET");
			expect(server.received[1].path).to.equal("/webPDF/rest/documents/" + DOCUMENT_ID + "/info");
			// The server reports the size of the update body only through the redirect target.
			expect(document.getDocumentId()).to.equal(DOCUMENT_ID);
			expect(document.getDocumentFile().fileSize).to.equal(update.body.length);
		});
});
