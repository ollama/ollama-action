// Pi adds an output limit even when the model has none configured.
// Leave the reasoning and output budget to Ollama.
export default function (pi) {
  pi.on('before_provider_request', ({ payload }) => {
    const { max_tokens, max_completion_tokens, ...request } = payload
    return request
  })
}
