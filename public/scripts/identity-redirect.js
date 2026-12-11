// public/scripts/identity-redirect.js
// Netlify Identity присылает клиенту письмо-приглашение со ссылкой вида
// https://сайт/#invite_token=... — она ведёт на главную, где виджета входа нет.
// Скрипт переносит такие ссылки в /admin/, где виджет есть. Сторонний код на главную не грузим.
(function () {
  var h = window.location.hash;
  if (/^#(invite_token|recovery_token|confirmation_token|email_change_token)=/.test(h)) {
    window.location.replace('/admin/' + h);
  }
})();
