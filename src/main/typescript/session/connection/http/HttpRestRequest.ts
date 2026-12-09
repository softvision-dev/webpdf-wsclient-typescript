import {
	AxiosError,
	AxiosProgressEvent,
	AxiosRequestConfig,
	AxiosRequestHeaders,
	AxiosResponse,
	RawAxiosRequestHeaders
} from "axios";
import {RestSession} from "../../rest/index.js";
import {DataFormats} from "../../DataFormat.js";
import {HttpMethod} from "./HttpMethod.js";
import {AuthMaterial} from "../../auth/index.js";
import {ClientResultException, ResultException, ServerResultException, WsclientErrors} from "../../../exception/index.js";
import HttpStatusCode from "./httpStatusCode.js";
import {HttpHeaders} from "./HttpHeader.js";

/**
 * An instance of {@link HttpRestRequest} monitors and executes a webPDF wsclient request executed within a
 * {@link RestSession} and handles the server´s response.
 */
export class HttpRestRequest {
	private readonly session: RestSession<any>;
	private acceptHeader: string;
	private requestConfig: AxiosRequestConfig;
	private responseContentType?: string;

	/**
	 * Creates a {@link HttpRestRequest} preparing and executing a request for a given {@link RestSession} to provide
	 * a matching response object.
	 *
	 * @param session the {@link RestSession} this {@link HttpRestRequest} is handling the request and response for.
	 */
	private constructor(session: RestSession<any>) {
		this.session = session;
		this.acceptHeader = DataFormats.JSON.getMimeType();
		this.requestConfig = {
			beforeRedirect: (options: Record<string, any>): void => {
				const requestHeaders: RawAxiosRequestHeaders = (this.requestConfig?.headers || {}) as RawAxiosRequestHeaders;

				if (typeof options.headers[HttpHeaders.AUTHORIZATION] === "undefined") {
					options.headers[HttpHeaders.AUTHORIZATION] = requestHeaders[HttpHeaders.AUTHORIZATION];
				}
			}
		};
	}

	/**
	 * Creates a {@link HttpRestRequest} preparing and executing a request for a given {@link RestSession} to provide
	 * a matching response object.
	 *
	 * @param session the {@link RestSession} this Rest request is handling.
	 * @return A {@link HttpRestRequest} preparing and executing a request for a given {@link RestSession} to provide
	 * a matching response object.
	 */
	public static createRequest(session: RestSession<any>): HttpRestRequest {
		return new HttpRestRequest(session);
	}

	/**
	 * Selects the MIME type  of the data transfer object that shall be accepted as a valid
	 * response payload for this {@link HttpRestRequest}.
	 *
	 * @param mimeType The MIME type  of the transfer data object that shall be accepted as a valid response payload for
	 *                 this {@link HttpRestRequest}.
	 * @return The {@link HttpRestRequest} instance itself.
	 */
	public setAcceptHeader(mimeType: string): HttpRestRequest {
		this.acceptHeader = mimeType;

		return this;
	}

	/**
	 * sets an additional {@link HttpHeaders} for this {@link AxiosRequestConfig}
	 *
	 * @param key The {@link HttpHeaders} to set
	 * @param value The value of the header
	 * @return The {@link HttpRestRequest} instance itself.
	 */
	public setAdditionalHeader(key: HttpHeaders, value: string): HttpRestRequest {
		if (typeof this.requestConfig.headers === "undefined") {
			this.requestConfig.headers = {} as AxiosRequestHeaders;
		}

		this.requestConfig.headers[key] = value;
		return this;
	}

	/**
	 * Prepare the {@link HttpRestRequest} to execute the selected {@link HttpMethod} on the given resource path
	 * ({@link URL}) and providing the given httpEntity as it´s data transfer object (parameters).
	 *
	 * @param httpMethod   The {@link HttpMethod} to execute.
	 * @param url          The resource url to execute the request on.
	 * @param contentType  The content type of the given http entity.
	 * @param httpEntity   The data to include in the request´s content.
	 * @param authMaterial The {@link AuthMaterial} to use for authorization.
	 * @return The {@link HttpRestRequest} instance itself.
	 * @throws ResultException Shall be thrown, if creating initializing the {@link HttpRestRequest} failed for the
	 *                         given parameters.
	 */
	public async buildRequest(
		httpMethod: HttpMethod, url: URL, httpEntity?: any, contentType?: string, authMaterial?: AuthMaterial
	): Promise<HttpRestRequest> {
		switch (httpMethod) {
			case HttpMethod.GET:
			case HttpMethod.POST:
			case HttpMethod.DELETE:
			case HttpMethod.PUT:
			case HttpMethod.HEAD:
				this.requestConfig.method = httpMethod;
				break;
			default:
				throw new ClientResultException(WsclientErrors.UNKNOWN_HTTP_METHOD);
		}

		this.requestConfig.url = url.toString();

		if (typeof this.requestConfig.responseEncoding === "undefined") {
			this.requestConfig.responseEncoding = "utf8";
		}

		// -1 is axios' own value for "unlimited" (for both limits).
		if (typeof this.requestConfig.maxContentLength === "undefined") {
			this.requestConfig.maxContentLength = -1;
		}

		// Do not replace -1 with Infinity: for any value above -1, axios 1.21 and later count a streamed
		// request body through an additional stream, which never ends for the Node.js form-data body. The
		// request is then never completed, so a redirect answering an upload is never followed.
		if (typeof this.requestConfig.maxBodyLength === "undefined") {
			this.requestConfig.maxBodyLength = -1;
		}

		if (typeof this.requestConfig.headers === "undefined") {
			this.requestConfig.headers = {} as AxiosRequestHeaders;
		}

		if (typeof this.requestConfig.headers[HttpHeaders.CONTENT_TYPE] === "undefined" &&
			typeof contentType !== "undefined") {
			this.requestConfig.headers[HttpHeaders.CONTENT_TYPE] = contentType;
		}

		this.requestConfig.headers[HttpHeaders.ACCEPT] = this.acceptHeader;
		if (this.acceptHeader === DataFormats.JSON.getMimeType()) {
			this.requestConfig.responseType = "json";
		} else if (this.acceptHeader === DataFormats.OCTET_STREAM.getMimeType() ||
			this.acceptHeader === DataFormats.MULTIPART.getMimeType()) {
			// Multipart bodies carry binary parts, so they must be read as raw bytes (like octet-stream)
			// to avoid axios coercing the response into a (corrupting) string/JSON representation.
			this.requestConfig.responseType = "arraybuffer";
		}

		let authorizationHeader: AxiosRequestHeaders | undefined;
		if (typeof authMaterial !== "undefined") {
			authorizationHeader = authMaterial.getAuthHeader();
		} else {
			authorizationHeader = (await this.session.getAuthProvider().provide(this.session)).getAuthHeader()
		}

		if (typeof authorizationHeader !== "undefined") {
			this.requestConfig.headers = {...this.requestConfig.headers, ...authorizationHeader};
		}

		if (typeof httpEntity !== "undefined") {
			this.requestConfig.data = httpEntity;
		}

		return this;
	}

	/**
	 * Sets a {@link AbortSignal} object that allows you to communicate with a DOM request (such as a Fetch) and abort it
	 * if required via an {@link AbortController} object.
	 *
	 * @param signal The {@link AbortSignal} object used in an {@link AbortController}
	 * @return The {@link HttpRestRequest} instance itself.
	 */
	public setAbortSignal(signal?: AbortSignal): HttpRestRequest {
		this.requestConfig.signal = signal;

		return this;
	}

	/**
	 * Sets a callback function receiving {@link AxiosProgressEvent}s to be called if the running upload progresses
	 *
	 * @param callback The function to be called when the upload progresses
	 * @return The {@link HttpRestRequest} instance itself.
	 */
	public setOnUploadProgress(callback?: (progressEvent: AxiosProgressEvent) => void): HttpRestRequest {
		this.requestConfig.onUploadProgress = callback;

		return this;
	}

	/**
	 * Sets A callback function receiving {@link AxiosProgressEvent}s to be called if the running download progresses
	 *
	 * @param callback The function to be called when the download progresses
	 * @return The {@link HttpRestRequest} instance itself.
	 */
	public setOnDownloadProgress(callback?: (progressEvent: AxiosProgressEvent) => void): HttpRestRequest {
		this.requestConfig.onDownloadProgress = callback;

		return this;
	}

	/**
	 * <p>
	 * Checks whether the given {@link AxiosResponse} represents a failure state and in that case shall rethrow the
	 * failure state in form of a matching {@link ResultException}.
	 * </p>
	 * <p>
	 * Should the failure state represent a server side failure is shall throw a {@link ServerResultException}.<br>
	 * </p>
	 * <p>
	 * A JSON body read as raw bytes (an {@link ArrayBuffer} or a byte view such as a Node.js Buffer) is decoded as
	 * UTF-8 and parsed; should it not parse, the decoded text is used as a text body instead. Only a JSON object is
	 * evaluated as a webPDF error. A failure state without any response data (undefined) is thrown as a
	 * {@link ClientResultException} for {@link WsclientErrors#HTTP_EMPTY_ENTITY}, which carries no status code; an
	 * empty body arrives as empty text or bytes and is not such a case. Any other failure state is thrown as a
	 * {@link ClientResultException} carrying the status code and the body; a non-empty text body becomes the detail
	 * of its message, otherwise the status text does. Should a non-empty JSON body read as bytes not parse, the
	 * reason becomes the cause of that {@link ClientResultException}. A body delivered as text never carries such a
	 * cause, as it cannot tell a JSON body that did not parse from a valid JSON string axios has already parsed.
	 * </p>
	 *
	 * @param httpResponse The {@link AxiosResponse} to check for a failure state.
	 * @throws ResultException Shall be thrown, if the {@link AxiosResponse} represents a failure state.
	 * @see ServerResultException
	 */
	private async checkResponse(httpResponse: AxiosResponse): Promise<void> {
		// any error?
		let code: number | undefined = httpResponse.status;
		if (typeof code !== "undefined" && code >= HttpStatusCode.OK && code < HttpStatusCode.MULTIPLE_CHOICES) {
			return;
		}

		// get the response
		let data: any = httpResponse.data;
		if (typeof data === "undefined") {
			throw new ClientResultException(WsclientErrors.HTTP_EMPTY_ENTITY);
		}

		let exceptionMessage: string = httpResponse.statusText;

		// is this a webPDF server response or a general server error?
		let contentType: string = httpResponse.headers[HttpHeaders.CONTENT_TYPE.toLowerCase()];
		// the reason a non-empty JSON body read as bytes does not parse, reported as the cause; a text body gets none,
		// as axios hands over a JSON body it cannot parse and a valid JSON string it parsed alike as text
		let parseFailure: Error | undefined;

		// If data are bytes and content type is JSON, parse it. Bytes arrive as an ArrayBuffer in the browser, but as a
		// Buffer under Node.js: a view on a larger, shared ArrayBuffer, so the view itself is decoded, never the
		// buffer behind it.
		if ((data instanceof ArrayBuffer || ArrayBuffer.isView(data)) && DataFormats.JSON.matches(contentType)) {
			const decoder: TextDecoder = new TextDecoder('utf-8');
			const jsonString: string = decoder.decode(data);
			try {
				data = JSON.parse(jsonString);
			} catch (ex: unknown) {
				// not valid JSON: keep the decoded text, as axios does for a JSON body it cannot parse
				data = jsonString;
				if (jsonString.length > 0 && ex instanceof Error) {
					parseFailure = ex;
				}
			}
		}

		// only an object can carry the fields of a webPDF error
		if (DataFormats.JSON.matches(contentType) && typeof data === "object" && data !== null) {
			let wsException: ServerResultException = ServerResultException.createWebserviceException(
				data.errorMessage,
				data.errorCode,
				data.stackTrace
			);

			if (wsException.getErrorCode() !== 0) {
				throw wsException;
			}
		}

		// an empty text carries no detail, so the status text remains the message
		if (typeof data === "string" && data.length > 0) {
			exceptionMessage = data;
		}

		// throw the extracted error message
		throw new ClientResultException(WsclientErrors.HTTP_CUSTOM_ERROR, parseFailure)
			.appendMessage(exceptionMessage)
			.setHttpErrorCode(code)
			.setHttpResponseBody(data);
	}

	/**
	 * <p>
	 * Executes {@link HttpRestRequest} and shall attempt to translate the response´s data to an instance of the given type.
	 *
	 * @return The resulting data transfer object {@link AxiosResponse} result data.
	 * </p>
	 */
	public async executeRequest(): Promise<any> {
		let response: AxiosResponse = await this.execute();

		return response.data;
	}

	/**
	 * Returns the {@code Content-Type} of the most recently executed response, or {@code undefined} if no response has
	 * been received yet or the response carried no {@code Content-Type} header. For multipart responses this includes
	 * the boundary parameter required to parse the body.
	 *
	 * @return The {@code Content-Type} of the most recently executed response, or {@code undefined}.
	 */
	public getResponseContentType(): string | undefined {
		return this.responseContentType;
	}

	/**
	 * <p>
	 * Executes {@link HttpRestRequest}.
	 * </p>
	 * <p>
	 * The resulting intermediate {@link AxiosResponse} shall be checked via {@link #checkResponse(ClassicHttpResponse)}}.
	 * </p>
	 *
	 * @return The resulting data transfer object {@link AxiosResponse}.
	 * @throws ResultException Shall be thrown, should the {@link AxiosResponse} not be readable or should it´s
	 *         validation via {@link #checkResponse(ClassicHttpResponse)} fail.
	 */
	public async execute(): Promise<AxiosResponse> {
		if (typeof this.requestConfig.url === "undefined") {
			throw new ClientResultException(WsclientErrors.INVALID_URL);
		}

		let response: AxiosResponse;

		try {
			response = await this.session.getHttpClient().request(this.requestConfig);
		} catch (e: any) {
			let error: AxiosError = e;

			if (typeof error.response !== "undefined") {
				await this.checkResponse(error.response);
			}

			throw ServerResultException.createWebserviceException(
				error.message, error.status || error.response?.status, error.stack
			);
		}

		await this.checkResponse(response);
		this.responseContentType = response.headers[HttpHeaders.CONTENT_TYPE.toLowerCase()];
		return response;
	}
}
