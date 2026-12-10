const sendCodeButton = document.getElementById("send-code");
const verifyCodeTarget = sendCodeButton?.dataset.verifyCodeTarget;

if (!(sendCodeButton instanceof HTMLButtonElement) || !verifyCodeTarget) {
  console.error("[verify-code-navigation] Missing the send-code button or target.");
} else {
  sendCodeButton.onclick = () => {
    window.location.href = verifyCodeTarget;
  };
}
