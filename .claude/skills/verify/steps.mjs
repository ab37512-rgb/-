// 우리 사이트에서 고장 나면 제일 큰일 나는 순서를 적는 곳.
// 정해진 순서: 가맹 문의 남기기. 사이트가 생기면 문의를 적어 보내고, 받는 쪽에 실제로 남았는지까지 본다.
// 비어 있으면 check.mjs가 "확인 못 함"으로 끝난다. 통과시키려고 지어내서 채우지 않는다.

// 사이트를 켜는 명령. 저장소 맨 위 폴더에서 실행된다. 예: 'npm run dev'
export const start = null;

// 켜진 사이트의 첫 화면 주소. 내 컴퓨터 주소만 된다. 예: 'http://localhost:3000/'
export const url = null;

// 순서. 위에서부터 차례로 하고, 하나라도 안 되면 거기서 멈춘다.
//   name   : 사람이 하는 일을 한 줄로
//   act    : 실제로 누르고 입력하기
//   check  : 됐는지 보기. "저장됐어요" 같은 안내문만 보지 말고, 새로고침한 뒤에도 남아 있는지 본다.
//   dialog : (있을 때만) 이 단계에서 뜨는 알림창의 글. 적으면 "확인"을 누른다. 적은 것이 안 뜨거나 안 적은 것이 뜨면 안 됨으로 본다.
// id는 돌릴 때마다 바뀌는 글자다. 예전에 넣은 것을 보고 통과하지 않도록 입력값에 붙인다.
// 예:
//   {
//     name: '이름을 적고 저장하면 새로고침해도 목록에 남는다',
//     act: async ({ page, id }) => {
//       await page.getByLabel('이름').fill(`연습 ${id}`);
//       await page.getByRole('button', { name: '저장' }).click();
//       await page.getByText('저장됐어요').waitFor();
//       await page.reload();
//     },
//     check: async ({ page, expect, id }) => {
//       await expect(page.getByText(`연습 ${id}`)).toBeVisible();
//     },
//   },
export const steps = [];

// 우리 사이트가 일부러 내는 오류 응답. 적지 않은 오류 응답은 안 됨으로 본다. 예: '401 /api/me'
export const expected = [];

// 바깥 서비스로 보내는 요청은 진짜로 나갈 수 있어서 막는다. 보내도 되는 연습용 서비스만 적는다. 예: 'sandbox.example.com'
export const sendOk = [];

// 여기서는 해 볼 수 없는 것. 결과에 "확인 못 함"으로 늘 같이 나온다.
// 예: '실제 카드 결제 (진짜 돈이 나가서 해 보지 않음)'
export const cannotCheck = [];
