import {RestDocument} from "./RestDocument.js";
import {DocumentManager, SharedDocumentDownload} from "./DocumentManager.js";
import {RestSession} from "../RestSession.js";
import {
	DocumentFile,
	FileCompress,
	FileCompressInterface,
	FileExtract,
	FileUpdate,
	HistoryEntry,
	Info,
	InfoType,
	Parameter,
	PdfPassword,
	ShareRequestOptions
} from "../../../generated-sources/index.js";
import {HttpMethod, HttpRestRequest, MultipartPart, parseMultipartMixed} from "../../connection/index.js";
import {ClientResultException, WsclientErrors} from "../../../exception/index.js";
import {DataFormats} from "../../DataFormat.js";
import {AxiosProgressEvent, AxiosResponse} from "axios";
import type NodeFormData from "form-data";
import {RestDocumentState} from "./RestDocumentState.js";
import {wsclientConfiguration} from "../../../configuration/index.js";

/**
 * An instance of {@link AbstractDocumentManager} allows to monitor and interact with the {@link RestDocument}s uploaded
 * to a {@link RestSession} of the webPDF server.
 *
 * @param <T_REST_DOCUMENT> The {@link RestDocument} type managed by the {@link AbstractDocumentManager}.
 */
export abstract class AbstractDocumentManager<T_REST_DOCUMENT extends RestDocument>
	implements DocumentManager<T_REST_DOCUMENT> {
	protected readonly session: RestSession<T_REST_DOCUMENT>;
	protected documentMap: Map<String, T_REST_DOCUMENT>;
	protected documentHistoryActive: boolean;

	/**
	 * Initializes a {@link DocumentManager} for the given {@link RestSession}.
	 *
	 * @param session The {@link RestSession} a {@link DocumentManager} shall be created for.
	 */
	public constructor(session: RestSession<T_REST_DOCUMENT>) {
		this.session = session;
		this.documentMap = new Map<String, T_REST_DOCUMENT>();
		this.documentHistoryActive = false;
	}

	/**
	 * @inheritDoc
	 */
	public getSession(): RestSession<T_REST_DOCUMENT> {
		return this.session;
	}

	/**
	 * @inheritDoc
	 */
	public async synchronizeDocument(documentFile: DocumentFile): Promise<T_REST_DOCUMENT> {
		if (documentFile.documentId === "") {
			throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
		}

		let synchronizedDocument: T_REST_DOCUMENT;
		if (this.containsDocument(documentFile.documentId)) {
			synchronizedDocument = this.getDocument(documentFile.documentId);
			this.accessInternalState(synchronizedDocument).setDocumentFile(documentFile);
		} else {
			synchronizedDocument = await this.createDocumentByFile(documentFile);
		}

		if (this.isDocumentHistoryActive()) {
			await this.synchronizeDocumentHistory(documentFile.documentId);
		}

		return synchronizedDocument;
	}

	/**
	 * @inheritDoc
	 */
	public async synchronize(fileList?: Array<DocumentFile>): Promise<Array<T_REST_DOCUMENT>> {
		let documentFileList: Array<DocumentFile>;

		if (typeof fileList === "undefined") {
			let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
				.buildRequest(HttpMethod.GET, this.session.getURL("documents/list"));
			let requestData: Array<any> = await request.executeRequest();

			documentFileList = requestData.map((data: any): DocumentFile => DocumentFile.fromJson(data));
		} else {
			documentFileList = fileList;
		}

		for (let documentFile of documentFileList) {
			await this.synchronizeDocument(documentFile);
		}

		let currentDocumentFileList: Array<T_REST_DOCUMENT> = this.getDocuments();
		for (let documentFile of currentDocumentFileList) {
			if (documentFileList.find((compare: DocumentFile): boolean => compare.documentId === documentFile.getDocumentId())) {
				continue;
			}

			this.documentMap.delete(documentFile.getDocumentId());
		}

		return this.getDocuments();
	}

	/**
	 * @inheritDoc
	 */
	public getDocument(documentId: string): T_REST_DOCUMENT {
		if (!this.containsDocument(documentId)) {
			throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
		}

		return this.documentMap.get(documentId)!;
	}

	/**
	 * @inheritDoc
	 */
	public getDocuments(): Array<T_REST_DOCUMENT> {
		return Array.from(this.documentMap.values());
	}

	/**
	 * @inheritDoc
	 */
	public containsDocument(documentId: string): boolean {
		return this.documentMap.has(documentId);
	}

	/**
	 * @inheritDoc
	 */
	public async downloadDocument(documentId: string, options?: {
		onProgress?: (event: AxiosProgressEvent) => void,
		abortSignal?: AbortSignal
	}): Promise<Uint8Array> {
		if (!this.containsDocument(documentId)) {
			throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
		}

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.setAcceptHeader(DataFormats.OCTET_STREAM.getMimeType())
			.setOnDownloadProgress(options?.onProgress)
			.setAbortSignal(options?.abortSignal)
			.buildRequest(HttpMethod.GET, this.session.getURL("documents/" + documentId));

		return new Uint8Array(await request.executeRequest());
	}

	/**
	 * @inheritDoc
	 */
	public async downloadArchive(documentIdList: Array<string>, options?: {
		onProgress?: (event: AxiosProgressEvent) => void,
		abortSignal?: AbortSignal
	}): Promise<Uint8Array> {
		for (let documentId of documentIdList) {
			if (!this.containsDocument(documentId)) {
				throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
			}
		}

		let fileCompress: FileCompress = new FileCompress({
			documentIdList: documentIdList,
			storeArchive: false,
			archiveFileName: "files"
		} as FileCompressInterface);

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.setAcceptHeader(DataFormats.OCTET_STREAM.getMimeType())
			.setOnDownloadProgress(options?.onProgress)
			.setAbortSignal(options?.abortSignal)
			.buildRequest(
				HttpMethod.POST,
				this.session.getURL("documents/compress"),
				this.prepareHttpEntity(fileCompress),
				DataFormats.JSON.getMimeType()
			);

		return new Uint8Array(await request.executeRequest());
	}

	/**
	 * @inheritDoc
	 */
	public async uploadDocument(data: Blob, fileName: string, options?: {
		onProgress?: (event: AxiosProgressEvent) => void,
		abortSignal?: AbortSignal
	}): Promise<T_REST_DOCUMENT> {
		let formData: FormData = new wsclientConfiguration.FormData();
		this.appendUploadData(formData, data, fileName);

		let searchParams: URLSearchParams = new URLSearchParams();
		searchParams.set("history", String(this.isDocumentHistoryActive()));

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.setOnUploadProgress(options?.onProgress)
			.setAbortSignal(options?.abortSignal)
			.buildRequest(
				HttpMethod.POST,
				this.session.getURL("documents", searchParams),
				formData
			);

		let documentFile: DocumentFile = DocumentFile.fromJson(
			await request.executeRequest()
		);

		return await this.synchronizeDocument(documentFile);
	}

	/**
	 * @inheritDoc
	 */
	public async deleteDocument(documentId: string): Promise<void> {
		if (!this.containsDocument(documentId)) {
			throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
		}

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.buildRequest(HttpMethod.DELETE, this.session.getURL("documents/" + documentId));

		await request.executeRequest();

		this.documentMap.delete(documentId);
	}

	/**
	 * @inheritDoc
	 */
	public async renameDocument(documentId: string, fileName: string): Promise<T_REST_DOCUMENT> {
		if (!this.containsDocument(documentId)) {
			throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
		}

		let parameter: FileUpdate = new FileUpdate({
			fileName: fileName
		});

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.buildRequest(
				HttpMethod.POST,
				this.session.getURL("documents/" + documentId + "/update"),
				this.prepareHttpEntity(parameter),
				DataFormats.JSON.getMimeType()
			);

		let documentFile: DocumentFile = DocumentFile.fromJson(
			await request.executeRequest()
		);

		return this.synchronizeDocument(documentFile);
	}


	/**
	 * @inheritDoc
	 */
	public isDocumentHistoryActive(): boolean {
		return this.documentHistoryActive;
	}

	/**
	 * @inheritDoc
	 */
	public setDocumentHistoryActive(documentHistoryActive: boolean): void {
		this.documentHistoryActive = documentHistoryActive;

		if (documentHistoryActive) {
			for (let document of this.getDocuments()) {
				this.synchronizeDocumentHistory(document.getDocumentId());
			}
		}
	}

	/**
	 * @inheritDoc
	 */
	public getDocumentHistory(documentId: string): Array<HistoryEntry> {
		if (!this.isDocumentHistoryActive()) {
			throw new ClientResultException(WsclientErrors.INVALID_HISTORY_DATA);
		}

		return this.getDocument(documentId).getHistory();
	}


	/**
	 * @inheritDoc
	 */
	public getDocumentHistoryEntry(documentId: string, historyId: number): HistoryEntry {
		if (!this.isDocumentHistoryActive()) {
			throw new ClientResultException(WsclientErrors.INVALID_HISTORY_DATA);
		}

		return this.getDocument(documentId).getHistoryEntry(historyId);
	}

	/**
	 * @inheritDoc
	 */
	public async updateDocumentHistory(documentId: string, historyEntry: HistoryEntry): Promise<HistoryEntry> {
		if (!this.isDocumentHistoryActive()) {
			throw new ClientResultException(WsclientErrors.INVALID_HISTORY_DATA);
		}

		if (!this.containsDocument(documentId)) {
			throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
		}

		let restDocument: T_REST_DOCUMENT = this.documentMap.get(documentId)!;
		let historyId: number = historyEntry.id;

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.buildRequest(
				HttpMethod.PUT,
				this.session.getURL("documents/" + documentId + "/history/" + historyId),
				this.prepareHttpEntity(historyEntry),
				DataFormats.JSON.getMimeType()
			)

		let resultHistoryBean: HistoryEntry = HistoryEntry.fromJson(
			await request.executeRequest()
		);

		restDocument = await this.synchronizeDocumentInfo(restDocument.getDocumentFile());
		this.accessInternalState(restDocument).updateHistoryEntry(resultHistoryBean);

		return resultHistoryBean;
	}

	/**
	 * Creates a new {@link RestWebServiceDocument} for the given document {@link documentFile}.
	 *
	 * @param documentFile The {@link documentFile} a matching {@link RestWebServiceDocument} shall be created for.
	 * @return The created {@link RestWebServiceDocument}.
	 */
	protected abstract createDocument(documentFile: DocumentFile): T_REST_DOCUMENT;

	/**
	 * Creates a new {@link RestDocument} for the given {@link DocumentFile}.
	 *
	 * @param documentFile The {@link DocumentFile} a matching {@link RestDocument} shall be created for.
	 * @return The created {@link RestDocument}.
	 * @throws ResultException Shall be thrown, should creating the document fail.
	 */
	private async createDocumentByFile(documentFile: DocumentFile): Promise<T_REST_DOCUMENT> {
		let restDocument: T_REST_DOCUMENT = this.createDocument(documentFile);
		this.accessInternalState(restDocument).setDocumentFile(documentFile);
		this.documentMap.set(documentFile.documentId, restDocument);
		await this.synchronizeDocumentInfo(documentFile);
		return restDocument;
	}

	/**
	 * Synchronize the state of the given {@link DocumentFile} with the webPDF server.
	 *
	 * @param documentFile The {@link DocumentFile} to synchronize.
	 * @return The matching {@link RestDocument}.
	 * @throws ResultException Shall be thrown, should the synchronization fail.
	 */
	private async synchronizeDocumentInfo(documentFile: DocumentFile): Promise<T_REST_DOCUMENT> {
		let documentId: string = documentFile.documentId;

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.buildRequest(HttpMethod.GET, this.session.getURL("documents/" + documentId + "/info"))

		let documentResultFile: DocumentFile = DocumentFile.fromJson(
			await request.executeRequest()
		);

		let restDocument: T_REST_DOCUMENT = this.documentMap.get(documentId)!;
		this.accessInternalState(restDocument).setDocumentFile(documentResultFile);

		if (this.isDocumentHistoryActive()) {
			this.synchronizeDocumentHistory(documentId);
		}

		return restDocument;
	}

	/**
	 * Synchronizes the document history for the {@link RestDocument} with the given document ID of this
	 * {@link DocumentManager} and the webPDF server.
	 *
	 * @param documentId The document ID of the {@link RestDocument} to synchronize the document history for.
	 * @throws ResultException Shall be thrown, should synchronizing the document history have failed.
	 */
	private async synchronizeDocumentHistory(documentId: string): Promise<void> {
		let restDocument: T_REST_DOCUMENT = this.getDocument(documentId);

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.buildRequest(HttpMethod.GET, this.session.getURL("documents/" + documentId + "/history"));

		let requestData: Array<any> = await request.executeRequest();

		let history: Array<HistoryEntry> = requestData.map((data: any): HistoryEntry => HistoryEntry.fromJson(data));

		for (let historyEntry of history) {
			this.accessInternalState(restDocument).updateHistoryEntry(historyEntry);
		}
	}

	/**
	 * @inheritDoc
	 */
	public async updateDocumentSecurity(documentId: string, passwordType: PdfPassword): Promise<T_REST_DOCUMENT> {
		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.buildRequest(
				HttpMethod.PUT,
				this.session.getURL("documents/" + documentId + "/security/password"),
				this.prepareHttpEntity(passwordType),
				DataFormats.JSON.getMimeType()
			);

		let documentFile: DocumentFile = DocumentFile.fromJson(
			await request.executeRequest()
		);

		return await this.synchronizeDocument(documentFile);
	}

	/**
	 * <p>
	 * Creates a pre-signed, login-free share URL for the {@link RestDocument} selected by documentId and returns it.
	 * <ul>
	 * <li>Anyone who has the returned URL can access the document until the share token expires.</li>
	 * <li>The validity period and one-time-use behaviour are controlled via the given {@link ShareRequestOptions};
	 * values left unset fall back to the server defaults.</li>
	 * </ul>
	 * </p>
	 *
	 * @param documentId The unique documentId of the document in the server´s document storage.
	 * @param options    The {@link ShareRequestOptions} defining the share link's expiration and one-time-use behaviour.
	 * @return The pre-signed share URL for the selected document.
	 * @throws ResultException Shall be thrown, should creating the share URL have failed.
	 */
	public async shareDocument(documentId: string, options: ShareRequestOptions): Promise<string> {
		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.setAcceptHeader(DataFormats.PLAIN.getMimeType())
			.buildRequest(
				HttpMethod.POST,
				this.session.getURL("documents/" + documentId + "/share"),
				this.prepareHttpEntity(options),
				DataFormats.JSON.getMimeType()
			);

		let shareUrl: any = await request.executeRequest();
		if (typeof shareUrl === "undefined" || shareUrl === null) {
			throw new ClientResultException(WsclientErrors.HTTP_EMPTY_ENTITY);
		}

		return shareUrl;
	}

	/**
	 * <p>
	 * Uploads the given {@link Blob} to the webPDF server and immediately creates a pre-signed, login-free share URL
	 * for it in a single call, returning that URL. The uploaded document is <b>not</b> added to this
	 * {@link DocumentManager}'s document storage.
	 * </p>
	 *
	 * @param data     The document {@link Blob} to upload and share.
	 * @param fileName The name of the uploaded document.
	 * @param options  The {@link ShareRequestOptions} defining the share link's expiration and one-time-use behaviour.
	 * @return The pre-signed share URL for the uploaded document.
	 * @throws ResultException Shall be thrown, should the upload or creating the share URL have failed.
	 */
	public async uploadAndShare(data: Blob, fileName: string, options: ShareRequestOptions): Promise<string> {
		let formData: FormData = new wsclientConfiguration.FormData();
		formData.append('filedata', data as any, fileName);

		let searchParams: URLSearchParams = new URLSearchParams();
		if (typeof options.expirationTime !== "undefined") {
			searchParams.set("expirationTime", String(options.expirationTime));
		}
		if (typeof options.oneTimeUse !== "undefined") {
			searchParams.set("oneTimeUse", String(options.oneTimeUse));
		}

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.setAcceptHeader(DataFormats.PLAIN.getMimeType())
			.buildRequest(
				HttpMethod.POST,
				this.session.getURL("documents/share", searchParams),
				formData
			);

		let shareUrl: any = await request.executeRequest();
		if (typeof shareUrl === "undefined" || shareUrl === null) {
			throw new ClientResultException(WsclientErrors.HTTP_EMPTY_ENTITY);
		}

		return shareUrl;
	}

	public downloadSharedDocument(shareUrl: string): Promise<Uint8Array>;
	public downloadSharedDocument(shareUrl: string, withMetadata: false): Promise<Uint8Array>;
	public downloadSharedDocument(shareUrl: string, withMetadata: true): Promise<SharedDocumentDownload>;

	/**
	 * <p>
	 * Downloads a document via a pre-signed, login-free share URL (as returned by {@link shareDocument}). When
	 * withMetadata is true, the {@code multipart/mixed} representation is requested and both the parsed
	 * {@link DocumentFile} metadata and the binary file data are returned; otherwise the raw
	 * {@code application/octet-stream} representation is returned as a {@link Buffer}.
	 * </p>
	 * <p>
	 * As the share URL is self-contained, the download does not require an authenticated session.
	 * </p>
	 *
	 * @param shareUrl     The pre-signed share URL of the document to download.
	 * @param withMetadata true to request the multipart representation and return the document metadata.
	 * @return A {@link Buffer} of the raw bytes, or a {@link SharedDocumentDownload} when withMetadata is true.
	 * @throws ResultException Shall be thrown, should the download have failed.
	 */
	public async downloadSharedDocument(
		shareUrl: string, withMetadata: boolean = false
	): Promise<Uint8Array | SharedDocumentDownload> {
		let shareUri: URL;
		try {
			shareUri = new URL(shareUrl);
		} catch (ex: any) {
			throw new ClientResultException(WsclientErrors.INVALID_URL, ex);
		}

		if (!withMetadata) {
			let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
				.setAcceptHeader(DataFormats.OCTET_STREAM.getMimeType())
				.buildRequest(HttpMethod.GET, shareUri);

			return new Uint8Array(await request.executeRequest());
		}

		let request: HttpRestRequest = HttpRestRequest.createRequest(this.session)
			.setAcceptHeader(DataFormats.MULTIPART.getMimeType());
		await request.buildRequest(HttpMethod.GET, shareUri);
		let response: AxiosResponse = await request.execute();

		let contentType: string | undefined = request.getResponseContentType();
		if (typeof contentType === "undefined") {
			throw new ClientResultException(WsclientErrors.HTTP_EMPTY_ENTITY);
		}

		// Split the multipart/mixed body into its parts, then discriminate the JSON metadata part from the binary
		// document part by Content-Type. The metadata part is decoded as UTF-8; the binary part stays byte-exact.
		let parts: MultipartPart[] = parseMultipartMixed(new Uint8Array(response.data), contentType);
		let jsonPart: MultipartPart | undefined = parts.find((part: MultipartPart): boolean =>
			typeof part.contentType !== "undefined" && DataFormats.JSON.matches(part.contentType));
		let binaryPart: MultipartPart | undefined = parts.find((part: MultipartPart): boolean =>
			typeof part.contentType === "undefined" || !DataFormats.JSON.matches(part.contentType));

		if (typeof jsonPart === "undefined") {
			throw new ClientResultException(WsclientErrors.HTTP_EMPTY_ENTITY);
		}

		return {
			documentFile: DocumentFile.fromJson(JSON.parse(new TextDecoder("utf-8").decode(jsonPart.data))),
			data: binaryPart?.data ?? new Uint8Array(0)
		};
	}

	/**
	 * Prepares a {@link Parameter} entity for internal requests to the webPDF server.
	 *
	 * @template T
	 * @param parameter The parameters, that shall be used for the request.
	 * @param {T}       The parameter type (data transfer object/bean) that shall be used.
	 * @return The resulting state of the data transfer object.
	 * @throws ResultException Shall be thrown, should the creation fail.
	 */
	private prepareHttpEntity<T extends Parameter>(parameter: T): string {
		try {
			return JSON.stringify(parameter.toJson());
		} catch (ex: any) {
			throw new ClientResultException(WsclientErrors.XML_OR_JSON_CONVERSION_FAILURE, ex);
		}
	}

	/**
	 * <p>
	 * Appends the file data of an upload as the {@code filedata} part of the given multipart form.
	 * </p>
	 * <p>
	 * Under Node.js the form is a stream of the form-data package, an old-style stream: when all of its parts are held
	 * in memory, it emits its whole content and its end synchronously within {@code pipe()}. With an upload progress
	 * callback, axios routes the request body through {@code stream.pipeline}, which attaches its end listener only
	 * after {@code pipe()} and so misses that end: the request is never completed, and the {@code 303 See Other}
	 * answering the upload is never followed. A non-empty Node.js {@link Buffer} is therefore appended as a readable
	 * stream of its bytes, together with its length: the stream delivers its data asynchronously, while the part
	 * headers, the {@code Content-Length} and the request body stay byte for byte the same. Any other data, and a form
	 * or a runtime without these capabilities (such as a browser), is appended unchanged.
	 * </p>
	 * <p>
	 * An empty {@link Buffer} is appended unchanged as well: form-data takes a known length of 0 for an unknown one, so
	 * the request would lose its {@code Content-Length} and be sent chunked. Uploading an empty {@link Buffer} with a
	 * progress callback therefore still does not complete when the server redirects.
	 * </p>
	 * <p>
	 * This works around the interplay of {@code stream.pipeline} with old-style streams, seen up to axios 1.22.0,
	 * form-data 4.0.7 and Node.js 24; it can be removed once axios no longer routes such a stream through
	 * {@code stream.pipeline}, or once {@code stream.pipeline} keeps the end of a stream that ends within
	 * {@code pipe()}.
	 * </p>
	 *
	 * @param formData The multipart form to append the file data to.
	 * @param data     The file data handed over by the caller.
	 * @param fileName The file name of the uploaded document.
	 */
	private appendUploadData(formData: FormData, data: Blob, fileName: string): void {
		let nodeFormData: NodeFormData = formData as unknown as NodeFormData;
		let canStream: boolean = typeof nodeFormData.getHeaders === "function" &&
			typeof Buffer !== "undefined" && Buffer.isBuffer(data) && data.length > 0 &&
			typeof process !== "undefined" && typeof process.getBuiltinModule === "function";

		if (!canStream) {
			formData.append('filedata', data as any, fileName);
			return;
		}

		let bytes: Buffer = data as unknown as Buffer;
		let nodeStream: typeof import("node:stream") = process.getBuiltinModule("node:stream");
		nodeFormData.append(
			'filedata',
			nodeStream.Readable.from([bytes], {objectMode: false}),
			{filename: fileName, knownLength: bytes.length}
		);
	}

	/**
	 * Requests access to the internal {@link RestDocumentState}.
	 *
	 * @param document The {@link RestDocument} to request access for.
	 * @return The internal {@link RestDocumentState}.
	 */
	protected abstract accessInternalState(document: T_REST_DOCUMENT): RestDocumentState<T_REST_DOCUMENT>;

	/**
	 * @inheritDoc
	 */
	public async getDocumentInfo(documentId: string, infoType: InfoType): Promise<Info> {
		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.buildRequest(
				HttpMethod.GET,
				this.session.getURL("documents/" + documentId + "/info/" + infoType)
			);

		return Info.fromJson(
			await request.executeRequest()
		);
	}

	/**
	 * @inheritDoc
	 */
	public async extractDocument(documentId: string, fileExtract: FileExtract): Promise<Array<T_REST_DOCUMENT>> {
		if (!this.containsDocument(documentId)) {
			throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
		}

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.buildRequest(
				HttpMethod.POST,
				this.session.getURL("documents/" + documentId + "/extract"),
				this.prepareHttpEntity(fileExtract),
				DataFormats.JSON.getMimeType()
			);

		let requestData: Array<any> = await request.executeRequest();
		let documentFileList: Array<DocumentFile> = requestData.map((data: any): DocumentFile => DocumentFile.fromJson(data));

		let resultDocuments: Array<T_REST_DOCUMENT> = [];
		for (let documentFile of documentFileList) {
			resultDocuments.push(await this.synchronizeDocument(documentFile));
		}

		return resultDocuments;
	}

	/**
	 * @inheritDoc
	 */
	public async extractArchiveFile(documentId: string, archivePath: string): Promise<Uint8Array> {
		if (!this.containsDocument(documentId)) {
			throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
		}

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.setAcceptHeader(DataFormats.OCTET_STREAM.getMimeType())
			.buildRequest(
				HttpMethod.GET,
				this.session.getURL("documents/" + documentId + "/archive/" + archivePath.split("/").map(encodeURIComponent).join("/"))
			);

		return new Uint8Array(await request.executeRequest());
	}

	/**
	 * @inheritDoc
	 */
	public async compressDocuments(fileCompress: FileCompress): Promise<T_REST_DOCUMENT> {
		let documentIdList: Array<string> = [];
		if (typeof fileCompress.documentIdList !== "undefined") {
			documentIdList = fileCompress.documentIdList;
		}

		for (let documentId of documentIdList) {
			if (!this.containsDocument(documentId)) {
				throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
			}
		}

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.setAcceptHeader(DataFormats.JSON.getMimeType())
			.buildRequest(
				HttpMethod.POST,
				this.session.getURL("documents/compress"),
				this.prepareHttpEntity(fileCompress),
				DataFormats.JSON.getMimeType()
			);

		let documentFile: DocumentFile = DocumentFile.fromJson(
			await request.executeRequest()
		);

		return await this.synchronizeDocument(documentFile);
	}

	/**
	 * @inheritDoc
	 */
	public async updateDocument(documentId: string, data: Blob): Promise<T_REST_DOCUMENT> {
		if (!this.containsDocument(documentId)) {
			throw new ClientResultException(WsclientErrors.INVALID_DOCUMENT);
		}

		let restDocument: T_REST_DOCUMENT = this.getDocument(documentId);
		let documentFile: DocumentFile = restDocument.getDocumentFile();

		let formData: FormData = new wsclientConfiguration.FormData();
		formData.append(
			'filedata', data as any, documentFile.fileName + "." + documentFile.fileExtension
		);

		let request: HttpRestRequest = await HttpRestRequest.createRequest(this.session)
			.buildRequest(
				HttpMethod.PUT,
				this.session.getURL("documents/" + documentId),
				formData
			);

		documentFile = DocumentFile.fromJson(
			await request.executeRequest()
		);

		return await this.synchronizeDocument(documentFile);
	}
}
