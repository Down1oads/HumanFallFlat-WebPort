using System.Runtime.InteropServices;
using System.Text;
using Multiplayer;
using TMPro;
using UnityEngine;
using UnityEngine.EventSystems;
using UnityEngine.UI;

public class MultiplayerMenu : MenuTransition
{
	private TMP_InputField roomCode;
	private UnityEngine.UI.Button joinRoom;
#if UNITY_WEBGL && !UNITY_EDITOR
	private readonly byte[] roomCodeBytes = new byte[11];
	private bool editingRoom;
	private bool menuFocused;
	[DllImport("__Internal")] private static extern void WebRoomEditCode(string value);
	[DllImport("__Internal")] private static extern int WebRoomReadCode([Out] byte[] value, int capacity);
	[DllImport("__Internal")] private static extern void WebRoomStopEditing();
#endif

	public override void OnGotFocus()
	{
		if (NetTransportWebLocal.Available && roomCode == null) AddRoomField();
#if UNITY_WEBGL && !UNITY_EDITOR
		menuFocused = true;
#endif
		base.OnGotFocus();
	}

	private void AddRoomField()
	{
		foreach (var button in GetComponentsInChildren<UnityEngine.UI.Button>(true))
			for (int index = 0; index < button.onClick.GetPersistentEventCount(); index++)
				if (button.onClick.GetPersistentMethodName(index) == nameof(JoinClick)) joinRoom = button;
		if (joinRoom == null) return;

		var sample = joinRoom.GetComponentInChildren<TextMeshProUGUI>(true);
		var row = new GameObject("Room code", typeof(RectTransform), typeof(Image), typeof(LayoutElement));
		row.SetActive(false);
		row.layer = joinRoom.gameObject.layer;
		row.transform.SetParent(joinRoom.transform.parent, false);
		row.transform.SetSiblingIndex(joinRoom.transform.GetSiblingIndex());
		var layout = row.GetComponent<LayoutElement>();
		layout.preferredHeight = joinRoom.GetComponent<LayoutElement>()?.preferredHeight ?? 70;
		var background = row.GetComponent<Image>();
		background.color = new Color(1f, 1f, 1f, 0.72f);
		roomCode = row.AddComponent<TMP_InputField>();
		roomCode.targetGraphic = background;
		roomCode.textViewport = (RectTransform)row.transform;
		roomCode.textComponent = MakeRoomLabel(row.transform, sample, "Code", "", Color.black);
		roomCode.placeholder = MakeRoomLabel(row.transform, sample, "Placeholder", "ROOM CODE", new Color(0, 0, 0, 0.65f));
		roomCode.lineType = TMP_InputField.LineType.SingleLine;
		roomCode.characterLimit = 6;
		roomCode.readOnly = true;
		roomCode.onValueChanged.AddListener(value => joinRoom.interactable = NetTransportWebLocal.IsRoomCode(value.Trim()));
		// Enter is handled by the web bridge (Update); a mouse click on the field must only select it, never join.
		row.AddComponent<RoomCodeSelect>();
		joinRoom.interactable = false;
		row.SetActive(true);
		GetComponent<AutoNavigation>()?.Invalidate();
	}

	protected override void Update()
	{
		base.Update();
#if UNITY_WEBGL && !UNITY_EDITOR
		if (roomCode == null) return;
		// Typing always goes to the code field while this screen is open; it does not depend on the field being selected.
		if (!menuFocused) return;
		if (!editingRoom)
		{
			WebRoomEditCode(roomCode.text);
			editingRoom = true;
		}
		int action = WebRoomReadCode(roomCodeBytes, roomCodeBytes.Length);
		if (action != 0)
		{
			int length = System.Array.IndexOf(roomCodeBytes, (byte)0);
			roomCode.text = Encoding.ASCII.GetString(roomCodeBytes, 0, length);
		}
		if (action == 2) JoinClick();
#endif
	}

	public override void OnLostFocus()
	{
#if UNITY_WEBGL && !UNITY_EDITOR
		menuFocused = false;
#endif
		StopEditingRoom();
		base.OnLostFocus();
	}

	private void StopEditingRoom()
	{
#if UNITY_WEBGL && !UNITY_EDITOR
		if (!editingRoom) return;
		WebRoomStopEditing();
		editingRoom = false;
#endif
	}

	private static TextMeshProUGUI MakeRoomLabel(Transform parent, TextMeshProUGUI sample, string name, string text, Color color)
	{
		var node = new GameObject(name, typeof(RectTransform), typeof(TextMeshProUGUI));
		node.transform.SetParent(parent, false);
		var rect = (RectTransform)node.transform;
		rect.anchorMin = Vector2.zero;
		rect.anchorMax = Vector2.one;
		rect.offsetMin = new Vector2(20, 0);
		rect.offsetMax = new Vector2(-20, 0);
		var label = node.GetComponent<TextMeshProUGUI>();
		label.font = sample.font;
		label.fontSharedMaterial = sample.fontSharedMaterial;
		label.fontSize = sample.fontSize;
		label.alignment = sample.alignment;
		label.raycastTarget = false;
		label.color = color;
		label.text = text;
		return label;
	}
	public void HostClick()
	{
		if (MenuSystem.CanInvoke)
		{
			if (NetTransportWebLocal.Available) Game.multiplayerLobbyLevel = 0;
			App.instance.HostGame();
		}
	}

	public void JoinClick()
	{
		if (NetTransportWebLocal.Available)
		{
			string code = roomCode == null ? "" : roomCode.text.Trim().ToUpperInvariant();
			if (NetTransportWebLocal.IsRoomCode(code) && MenuSystem.CanInvoke) App.instance.JoinGame(code);
			return;
		}
		if (MenuSystem.CanInvoke)
		{
			if (NetGame.instance.transport != null && NetGame.instance.transport.SupportsLobbyListings())
			{
				TransitionForward<MultiplayerSelectLobbyMenu>();
				return;
			}
			Debug.LogError("Need UI to enter IP");
			TransitionForward<MainMenu>();
		}
	}

	public void BackClick()
	{
		if (MenuSystem.CanInvoke)
		{
			if (NetTransportWebLocal.Available) TransitionBack<SelectPlayersMenu>();
			else TransitionBack<MainMenu>();
		}
	}

	public override void ApplyMenuEffects()
	{
		MenuCameraEffects.FadeInPauseMenu();
	}

	public override void OnBack()
	{
		BackClick();
	}
}

class RoomCodeSelect : MonoBehaviour, IPointerDownHandler, IPointerClickHandler
{
	public void OnPointerDown(PointerEventData eventData) { Select(); }
	public void OnPointerClick(PointerEventData eventData) { Select(); }
	void Select() { if (EventSystem.current != null) EventSystem.current.SetSelectedGameObject(gameObject); }
}
